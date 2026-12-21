package com.kao.stream.audio;

import android.util.Log;

import java.io.BufferedReader;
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
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lightweight loopback HTTP audio proxy on 127.0.0.1 that translates open-ended
 * Range requests into bounded 512 KB upstream chunks with the required User-Agent.
 */
public class LocalAudioProxy {
    private static final String TAG = "LocalAudioProxy";
    private static final int CHUNK_SIZE = 512 * 1024; // 512 KB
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

    private final Map<String, StreamEntry> streams = new ConcurrentHashMap<>();
    private ServerSocket serverSocket;
    private ExecutorService clientPool;
    private Thread acceptThread;
    private volatile boolean running = false;
    private int port = -1;

    public synchronized void start() throws IOException {
        if (running && serverSocket != null && !serverSocket.isClosed()) {
            return;
        }
        serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        port = serverSocket.getLocalPort();
        clientPool = Executors.newFixedThreadPool(4);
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

            long contentLength = end - start + 1;
            StringBuilder headerBuilder = new StringBuilder();
            if (isPartial) {
                headerBuilder.append("HTTP/1.1 206 Partial Content\r\n");
                headerBuilder.append("Content-Range: bytes ")
                    .append(start).append("-").append(end).append("/").append(totalSize).append("\r\n");
            } else {
                headerBuilder.append("HTTP/1.1 200 OK\r\n");
            }
            headerBuilder.append("Content-Type: ").append(entry.mimeType).append("\r\n");
            headerBuilder.append("Content-Length: ").append(contentLength).append("\r\n");
            headerBuilder.append("Accept-Ranges: bytes\r\n");
            headerBuilder.append("Connection: close\r\n\r\n");

            out.write(headerBuilder.toString().getBytes(StandardCharsets.US_ASCII));
            out.flush();

            if ("HEAD".equals(method)) {
                return;
            }

            byte[] buffer = new byte[IO_BUFFER_SIZE];
            long pos = start;
            while (pos <= end && running && !Thread.currentThread().isInterrupted()) {
                long chunkEnd = Math.min(pos + CHUNK_SIZE - 1, end);
                streamUpstreamChunk(entry, pos, chunkEnd, out, buffer);
                pos = chunkEnd + 1;
            }
            out.flush();
        } catch (IOException e) {
            // Client disconnect / seek cancellation is normal; log at debug level.
            Log.d(TAG, "Client connection ended: " + e.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "Unexpected proxy error: " + e.getMessage());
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

    private void streamUpstreamChunk(
        StreamEntry entry,
        long start,
        long end,
        OutputStream out,
        byte[] buffer
    ) throws IOException {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(entry.targetUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", entry.userAgent);
            conn.setRequestProperty("Range", "bytes=" + start + "-" + end);

            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_PARTIAL && code != HttpURLConnection.HTTP_OK) {
                throw new IOException("Upstream HTTP " + code);
            }

            try (InputStream in = conn.getInputStream()) {
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                }
            }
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
