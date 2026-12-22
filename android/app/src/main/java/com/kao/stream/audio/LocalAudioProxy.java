package com.kao.stream.audio;

import android.util.Log;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lightweight loopback HTTP audio proxy on 127.0.0.1 that translates open-ended
 * Range requests into bounded 512 KB upstream chunks with 1-chunk prefetch,
 * delayed response headers, transient retry, and bounded LRU stream metadata.
 */
public class LocalAudioProxy {
    private static final String TAG = "LocalAudioProxy";
    private static final int CHUNK_SIZE = 512 * 1024; // 512 KB bounded chunks
    private static final int MAX_REGISTERED_STREAMS = 20;
    private static final int IO_BUFFER_SIZE = 16 * 1024;
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 15_000;

    private static final Pattern RANGE_PATTERN = Pattern.compile("bytes=(\\d*)-(\\d*)");
    private static final Pattern CONTENT_RANGE_TOTAL_PATTERN = Pattern.compile("/(\\d+)$");

    public static final class StreamEntry {
        public final String targetUrl;
        public final String userAgent;
        public final String mimeType;
        public volatile long contentLength;

        public StreamEntry(String targetUrl, String userAgent, String mimeType, long contentLength) {
            this.targetUrl = targetUrl;
            this.userAgent = userAgent != null ? userAgent : "Mozilla/5.0";
            this.mimeType = (mimeType != null && !mimeType.isEmpty())
                ? mimeType.split(";")[0].trim()
                : "audio/webm";
            this.contentLength = contentLength;
        }
    }

    private static final class UpstreamChunk {
        final int statusCode;
        final byte[] data;

        UpstreamChunk(int statusCode, byte[] data) {
            this.statusCode = statusCode;
            this.data = data;
        }
    }

    // Bounded LRU map (max 20 streams) to prevent all-day memory growth
    private final Map<String, StreamEntry> streams = Collections.synchronizedMap(
        new LinkedHashMap<String, StreamEntry>(MAX_REGISTERED_STREAMS + 1, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, StreamEntry> eldest) {
                return size() > MAX_REGISTERED_STREAMS;
            }
        }
    );

    private ServerSocket serverSocket;
    private ExecutorService clientPool;
    private ExecutorService prefetchPool;
    private Thread acceptThread;
    private volatile boolean running = false;
    private int port = -1;

    public synchronized void start() throws IOException {
        if (running && serverSocket != null && !serverSocket.isClosed()) {
            return;
        }
        serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        port = serverSocket.getLocalPort();
        clientPool = Executors.newFixedThreadPool(6);
        prefetchPool = Executors.newFixedThreadPool(2);
        running = true;

        acceptThread = new Thread(this::acceptLoop, "LocalAudioProxy-Accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
        Log.i(TAG, "Started local audio proxy on 127.0.0.1:" + port);
    }

    public synchronized void stop() {
        running = false;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {
            }
            serverSocket = null;
        }
        if (clientPool != null) {
            clientPool.shutdownNow();
            clientPool = null;
        }
        if (prefetchPool != null) {
            prefetchPool.shutdownNow();
            prefetchPool = null;
        }
        if (acceptThread != null) {
            acceptThread.interrupt();
            acceptThread = null;
        }
        streams.clear();
        port = -1;
    }

    public int getPort() {
        return port;
    }

    public String registerStream(
        String streamId,
        String targetUrl,
        String userAgent,
        String mimeType,
        long contentLength
    ) throws IOException {
        if (!running) {
            start();
        }
        streams.put(streamId, new StreamEntry(targetUrl, userAgent, mimeType, contentLength));
        String encodedId = URLEncoder.encode(streamId, "UTF-8");
        return "http://127.0.0.1:" + port + "/stream/" + encodedId;
    }

    private void acceptLoop() {
        while (running && serverSocket != null && !serverSocket.isClosed()) {
            try {
                Socket client = serverSocket.accept();
                ExecutorService pool = clientPool;
                if (pool != null && !pool.isShutdown()) {
                    pool.execute(() -> handleClient(client));
                } else {
                    client.close();
                }
            } catch (IOException e) {
                if (running) {
                    Log.w(TAG, "Accept error: " + e.getMessage());
                }
            }
        }
    }

    private void handleClient(Socket socket) {
        Future<UpstreamChunk> nextChunkFuture = null;
        try (Socket client = socket) {
            client.setSoTimeout(READ_TIMEOUT_MS);
            BufferedReader reader = new BufferedReader(
                new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII)
            );
            OutputStream out = client.getOutputStream();

            String requestLine = reader.readLine();
            if (requestLine == null || requestLine.isEmpty()) {
                return;
            }

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                writeSimpleResponse(out, 400, "Bad Request", "Invalid request line");
                return;
            }

            String method = parts[0].toUpperCase(Locale.US);
            String rawPath = parts[1];
            int queryIdx = rawPath.indexOf('?');
            String path = queryIdx >= 0 ? rawPath.substring(0, queryIdx) : rawPath;

            String rangeHeader = null;
            String line;
            while ((line = reader.readLine()) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String headerName = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    if ("range".equals(headerName)) {
                        rangeHeader = line.substring(colon + 1).trim();
                    }
                }
            }

            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                writeSimpleResponse(out, 405, "Method Not Allowed", "Only GET/HEAD supported");
                return;
            }

            if (!path.startsWith("/stream/")) {
                writeSimpleResponse(out, 404, "Not Found", "Unknown route");
                return;
            }

            String streamId = URLDecoder.decode(path.substring("/stream/".length()), "UTF-8");
            StreamEntry entry = streams.get(streamId);
            if (entry == null) {
                writeSimpleResponse(out, 404, "Not Found", "Stream not registered");
                return;
            }

            long totalSize = entry.contentLength;
            if (totalSize <= 0) {
                totalSize = probeContentLength(entry);
                if (totalSize > 0) {
                    entry.contentLength = totalSize;
                }
            }

            if (totalSize <= 0) {
                writeSimpleResponse(out, 502, "Bad Gateway", "Unable to determine audio size");
                return;
            }

            long start = 0;
            long end = totalSize - 1;
            boolean isPartial = false;

            if (rangeHeader != null) {
                Matcher matcher = RANGE_PATTERN.matcher(rangeHeader);
                if (matcher.find()) {
                    isPartial = true;
                    String startStr = matcher.group(1);
                    String endStr = matcher.group(2);
                    if (startStr != null && !startStr.isEmpty()) {
                        start = Long.parseLong(startStr);
                    }
                    if (endStr != null && !endStr.isEmpty()) {
                        end = Math.min(Long.parseLong(endStr), totalSize - 1);
                    }
                }
            }

            if (start < 0 || start >= totalSize || end < start) {
                String headers = "HTTP/1.1 416 Range Not Satisfiable\r\n"
                    + "Content-Range: bytes */" + totalSize + "\r\n"
                    + "Connection: close\r\n\r\n";
                out.write(headers.getBytes(StandardCharsets.US_ASCII));
                out.flush();
                return;
            }

            if ("HEAD".equals(method)) {
                writeStreamHeaders(out, entry.mimeType, isPartial, start, end, totalSize);
                return;
            }

            boolean headersSent = false;
            long pos = start;

            while (pos <= end && running && !Thread.currentThread().isInterrupted()) {
                long chunkEnd = Math.min(pos + CHUNK_SIZE - 1, end);
                UpstreamChunk current;

                if (nextChunkFuture != null) {
                    Future<UpstreamChunk> future = nextChunkFuture;
                    nextChunkFuture = null;
                    try {
                        current = future.get();
                    } catch (ExecutionException e) {
                        Throwable cause = e.getCause();
                        if (cause instanceof IOException) {
                            current = fetchChunkWithRetry(entry, pos, chunkEnd);
                        } else {
                            throw new IOException("Prefetch failed", cause);
                        }
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                } else {
                    current = fetchChunkWithRetry(entry, pos, chunkEnd);
                }

                int code = current.statusCode;
                if (code != HttpURLConnection.HTTP_PARTIAL && code != HttpURLConnection.HTTP_OK || current.data == null) {
                    if (!headersSent) {
                        writeSimpleResponse(out, code, "Upstream Error", "Upstream HTTP " + code);
                    }
                    return;
                }

                // Delay committing 200/206 response headers until the first upstream chunk succeeds
                if (!headersSent) {
                    writeStreamHeaders(out, entry.mimeType, isPartial, start, end, totalSize);
                    headersSent = true;
                }

                // Prefetch next 512 KB chunk into RAM while writing current chunk to ExoPlayer
                final long nextPos = chunkEnd + 1;
                ExecutorService pfPool = prefetchPool;
                if (nextPos <= end && running && pfPool != null && !pfPool.isShutdown()) {
                    final long nextEnd = Math.min(nextPos + CHUNK_SIZE - 1, end);
                    nextChunkFuture = pfPool.submit(() -> fetchChunkWithRetry(entry, nextPos, nextEnd));
                }

                out.write(current.data);
                pos = nextPos;
            }
            out.flush();
        } catch (IOException e) {
            Log.d(TAG, "Client connection ended: " + e.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "Unexpected proxy error: " + e.getMessage());
        } finally {
            if (nextChunkFuture != null && !nextChunkFuture.isDone()) {
                nextChunkFuture.cancel(true);
            }
        }
    }

    private void writeStreamHeaders(
        OutputStream out,
        String mimeType,
        boolean isPartial,
        long start,
        long end,
        long totalSize
    ) throws IOException {
        long contentLength = end - start + 1;
        StringBuilder headerBuilder = new StringBuilder();
        if (isPartial) {
            headerBuilder.append("HTTP/1.1 206 Partial Content\r\n");
            headerBuilder.append("Content-Range: bytes ")
                .append(start).append("-").append(end).append("/").append(totalSize).append("\r\n");
        } else {
            headerBuilder.append("HTTP/1.1 200 OK\r\n");
        }
        headerBuilder.append("Content-Type: ").append(mimeType).append("\r\n");
        headerBuilder.append("Content-Length: ").append(contentLength).append("\r\n");
        headerBuilder.append("Accept-Ranges: bytes\r\n");
        headerBuilder.append("Connection: close\r\n\r\n");
        out.write(headerBuilder.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private UpstreamChunk fetchChunkWithRetry(StreamEntry entry, long start, long end) throws IOException {
        try {
            return fetchUpstreamChunk(entry, start, end);
        } catch (IOException firstErr) {
            if (!running || Thread.currentThread().isInterrupted()) {
                throw firstErr;
            }
            Log.d(TAG, "Retrying upstream chunk " + start + "-" + end + ": " + firstErr.getMessage());
            return fetchUpstreamChunk(entry, start, end);
        }
    }

    private UpstreamChunk fetchUpstreamChunk(StreamEntry entry, long start, long end) throws IOException {
        HttpURLConnection conn = null;
        boolean reusable = false;
        try {
            conn = (HttpURLConnection) new URL(entry.targetUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", entry.userAgent);
            conn.setRequestProperty("Range", "bytes=" + start + "-" + end);
            conn.setRequestProperty("Connection", "keep-alive");

            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_PARTIAL && code != HttpURLConnection.HTTP_OK) {
                return new UpstreamChunk(code, null);
            }

            int expectedSize = (int) Math.min(CHUNK_SIZE, Math.max(1024, end - start + 1));
            ByteArrayOutputStream baos = new ByteArrayOutputStream(expectedSize);
            byte[] buf = new byte[IO_BUFFER_SIZE];
            try (InputStream in = conn.getInputStream()) {
                int read;
                while ((read = in.read(buf)) != -1) {
                    baos.write(buf, 0, read);
                }
            }
            reusable = true;
            return new UpstreamChunk(code, baos.toByteArray());
        } finally {
            if (conn != null && !reusable) {
                conn.disconnect();
            }
        }
    }

    private long probeContentLength(StreamEntry entry) throws IOException {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(entry.targetUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", entry.userAgent);
            conn.setRequestProperty("Range", "bytes=0-1023");

            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_PARTIAL || code == HttpURLConnection.HTTP_OK) {
                String contentRange = conn.getHeaderField("Content-Range");
                if (contentRange != null) {
                    Matcher m = CONTENT_RANGE_TOTAL_PATTERN.matcher(contentRange);
                    if (m.find()) {
                        return Long.parseLong(m.group(1));
                    }
                }
                String contentLengthHeader = conn.getHeaderField("Content-Length");
                if (contentLengthHeader != null) {
                    try {
                        long len = Long.parseLong(contentLengthHeader.trim());
                        if (len > 0) {
                            return len;
                        }
                    } catch (NumberFormatException ignored) {
                    }
                }
            }
            return -1;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private void writeSimpleResponse(OutputStream out, int code, String reason, String body)
        throws IOException {
        byte[] bodyBytes = body.getBytes(StandardCharsets.UTF_8);
        String headers = "HTTP/1.1 " + code + " " + reason + "\r\n"
            + "Content-Type: text/plain; charset=utf-8\r\n"
            + "Content-Length: " + bodyBytes.length + "\r\n"
            + "Connection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.US_ASCII));
        out.write(bodyBytes);
        out.flush();
    }
}
