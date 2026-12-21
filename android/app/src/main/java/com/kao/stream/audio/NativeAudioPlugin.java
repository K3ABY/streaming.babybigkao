package com.kao.stream.audio;

import android.Manifest;
import android.content.ComponentName;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.annotation.NonNull;
import androidx.core.content.ContextCompat;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.google.common.util.concurrent.ListenableFuture;

import java.util.concurrent.ExecutionException;

/**
 * Capacitor plugin bridging JS playback commands to Media3 KaoMediaService
 * and routing upstream audio through LocalAudioProxy (512 KB bounded Range chunks).
 */
@UnstableApi
@CapacitorPlugin(
    name = "NativeAudio",
    permissions = {
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        )
    }
)
public class NativeAudioPlugin extends Plugin {
    private static final long PROGRESS_INTERVAL_MS = 500L;

    private LocalAudioProxy audioProxy;
    private ListenableFuture<MediaController> controllerFuture;
    private MediaController mediaController;
    private Handler mainHandler;
    private boolean notificationPermissionRequested = false;

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            if (mediaController != null && mediaController.isPlaying()) {
                emitTimeUpdate();
                mainHandler.postDelayed(this, PROGRESS_INTERVAL_MS);
            }
        }
    };

    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onIsPlayingChanged(boolean isPlaying) {
            emitStateChange();
            mainHandler.removeCallbacks(progressRunnable);
            if (isPlaying) {
                mainHandler.post(progressRunnable);
            }
        }

        @Override
        public void onPlaybackStateChanged(int playbackState) {
            emitStateChange();
            if (playbackState == Player.STATE_ENDED) {
                mainHandler.removeCallbacks(progressRunnable);
                notifyListeners("ended", new JSObject());
            }
        }

        @Override
        public void onPlayerError(@NonNull PlaybackException error) {
            mainHandler.removeCallbacks(progressRunnable);
            JSObject payload = new JSObject();
            String msg = error.getMessage() != null ? error.getMessage() : "Playback error";
            if (error.getCause() != null && error.getCause().getMessage() != null) {
                msg = msg + " (" + error.getCause().getMessage() + ")";
            }
            payload.put("message", msg);
            notifyListeners("error", payload);
        }
    };

    @Override
    public void load() {
        mainHandler = new Handler(Looper.getMainLooper());
        audioProxy = new LocalAudioProxy();

        KaoMediaService.setTransportCallback(new KaoMediaService.TransportCallback() {
            @Override
            public void onNextRequested() {
                notifyListeners("nextRequested", new JSObject());
            }

            @Override
            public void onPrevRequested() {
                notifyListeners("prevRequested", new JSObject());
            }
        });
    }

    private interface ErrorCallback {
        void onError(String message);
    }

    private void ensureController(Runnable onReady, ErrorCallback onError) {
        mainHandler.post(() -> {
            if (mediaController != null && mediaController.isConnected()) {
                onReady.run();
                return;
            }

            if (controllerFuture == null) {
                SessionToken token = new SessionToken(
                    getContext(),
                    new ComponentName(getContext(), KaoMediaService.class)
                );
                controllerFuture = new MediaController.Builder(getContext(), token).buildAsync();
            }

            controllerFuture.addListener(() -> {
                try {
                    MediaController ctrl = controllerFuture.get();
                    if (mediaController != ctrl) {
                        if (mediaController != null) {
                            mediaController.removeListener(playerListener);
                        }
                        mediaController = ctrl;
                        mediaController.addListener(playerListener);
                    }
                    onReady.run();
                } catch (ExecutionException | InterruptedException e) {
                    controllerFuture = null;
                    onError.onError(e.getMessage() != null ? e.getMessage() : "Failed to connect to media service");
                }
            }, ContextCompat.getMainExecutor(getContext()));
        });
    }

    private void requestNotificationsIfNeeded() {
        if (notificationPermissionRequested || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        notificationPermissionRequested = true;
        int granted = ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS);
        if (granted != PackageManager.PERMISSION_GRANTED && getActivity() != null) {
            getActivity().requestPermissions(new String[]{ Manifest.permission.POST_NOTIFICATIONS }, 1001);
        }
    }

    @PluginMethod
    public void loadAndPlay(PluginCall call) {
        String id = call.getString("id");
        String url = call.getString("url");
        if (id == null || id.isEmpty() || url == null || url.isEmpty()) {
            call.reject("Missing id or url");
            return;
        }

        String title = call.getString("title", "Unknown Title");
        String artist = call.getString("artist", "Unknown Artist");
        String artwork = call.getString("artwork", "");
        String userAgent = call.getString("userAgent", "Mozilla/5.0");
        String mimeType = call.getString("mimeType", "audio/webm");
        Long contentLengthObj = call.getLong("contentLength", -1L);
        long contentLength = contentLengthObj != null ? contentLengthObj : -1L;

        requestNotificationsIfNeeded();

        final String proxyUrl;
        try {
            proxyUrl = audioProxy.registerStream(id, url, userAgent, mimeType, contentLength);
        } catch (Exception e) {
            call.reject("LocalAudioProxy error: " + e.getMessage());
            return;
        }

        ensureController(() -> {
            try {
                MediaMetadata.Builder metaBuilder = new MediaMetadata.Builder()
                    .setTitle(title)
                    .setArtist(artist);
                if (artwork != null && !artwork.isEmpty()) {
                    metaBuilder.setArtworkUri(Uri.parse(artwork));
                }

                MediaItem.Builder itemBuilder = new MediaItem.Builder()
                    .setMediaId(id)
                    .setUri(proxyUrl)
                    .setMediaMetadata(metaBuilder.build());

                if (mimeType != null && !mimeType.isEmpty()) {
                    itemBuilder.setMimeType(mimeType.split(";")[0].trim());
                }

                mediaController.setMediaItem(itemBuilder.build());
                mediaController.prepare();
                mediaController.play();
                call.resolve();
            } catch (Exception e) {
                call.reject("Media3 playback failed: " + e.getMessage());
            }
        }, call::reject);
    }

    @PluginMethod
    public void play(PluginCall call) {
        ensureController(() -> {
            mediaController.play();
            call.resolve();
        }, call::reject);
    }

    @PluginMethod
    public void pause(PluginCall call) {
        ensureController(() -> {
            mediaController.pause();
            call.resolve();
        }, call::reject);
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        Double positionObj = call.getDouble("position", 0.0);
        double positionSec = positionObj != null ? positionObj : 0.0;
        long positionMs = Math.max(0L, Math.round(positionSec * 1000.0));
        ensureController(() -> {
            mediaController.seekTo(positionMs);
            emitTimeUpdate();
            call.resolve();
        }, call::reject);
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        Double volumeObj = call.getDouble("volume", 1.0);
        double volume = volumeObj != null ? volumeObj : 1.0;
        float clamped = (float) Math.max(0.0, Math.min(1.0, volume));
        ensureController(() -> {
            mediaController.setVolume(clamped);
            call.resolve();
        }, call::reject);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        ensureController(() -> {
            mediaController.stop();
            mediaController.clearMediaItems();
            call.resolve();
        }, call::reject);
    }

    private void emitStateChange() {
        if (mediaController == null) return;
        JSObject payload = new JSObject();
        int state = mediaController.getPlaybackState();
        payload.put("isPlaying", mediaController.isPlaying());
        payload.put("isBuffering", state == Player.STATE_BUFFERING);
        payload.put("currentTime", Math.max(0.0, mediaController.getCurrentPosition() / 1000.0));
        long durMs = mediaController.getDuration();
        payload.put("duration", durMs > 0 ? durMs / 1000.0 : 0.0);
        notifyListeners("stateChange", payload);
    }

    private void emitTimeUpdate() {
        if (mediaController == null) return;
        JSObject payload = new JSObject();
        payload.put("currentTime", Math.max(0.0, mediaController.getCurrentPosition() / 1000.0));
        long durMs = mediaController.getDuration();
        payload.put("duration", durMs > 0 ? durMs / 1000.0 : 0.0);
        notifyListeners("timeUpdate", payload);
    }

    @Override
    protected void handleOnDestroy() {
        if (mainHandler != null) {
            mainHandler.removeCallbacks(progressRunnable);
        }
        KaoMediaService.setTransportCallback(null);
        if (mediaController != null) {
            mediaController.removeListener(playerListener);
            mediaController = null;
        }
        if (controllerFuture != null) {
            MediaController.releaseFuture(controllerFuture);
            controllerFuture = null;
        }
        if (audioProxy != null) {
            audioProxy.stop();
            audioProxy = null;
        }
        super.handleOnDestroy();
    }
}
