package com.kao.stream.audio;

import android.content.Intent;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

/**
 * Foreground Media3 MediaSessionService providing background playback,
 * audio focus, noisy-audio handling, Wi-Fi/CPU wake lock, and lock-screen controls.
 */
@UnstableApi
public class KaoMediaService extends MediaSessionService {

    public interface TransportCallback {
        void onNextRequested();
        void onPrevRequested();
    }

    private static volatile TransportCallback transportCallback;

    public static void setTransportCallback(@Nullable TransportCallback callback) {
        transportCallback = callback;
    }

    private ExoPlayer exoPlayer;
    private MediaSession mediaSession;

    @Override
    public void onCreate() {
        super.onCreate();

        AudioAttributes audioAttributes = new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build();

        DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                30_000, // minBufferMs (30s)
                90_000, // maxBufferMs (90s)
                2_500,  // bufferForPlaybackMs (2.5s)
                5_000   // bufferForPlaybackAfterRebufferMs (5s)
            )
            .build();

        exoPlayer = new ExoPlayer.Builder(this)
            .setLoadControl(loadControl)
            .setAudioAttributes(audioAttributes, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build();

        // Expose Next/Previous commands on lock-screen & Bluetooth controls and delegate to JS queue
        ForwardingPlayer sessionPlayer = new ForwardingPlayer(exoPlayer) {
            @NonNull
            @Override
            public Commands getAvailableCommands() {
                return super.getAvailableCommands()
                    .buildUpon()
                    .add(COMMAND_SEEK_TO_NEXT)
                    .add(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                    .add(COMMAND_SEEK_TO_PREVIOUS)
                    .add(COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                    .build();
            }

            @Override
            public boolean isCommandAvailable(int command) {
                if (command == COMMAND_SEEK_TO_NEXT
                    || command == COMMAND_SEEK_TO_NEXT_MEDIA_ITEM
                    || command == COMMAND_SEEK_TO_PREVIOUS
                    || command == COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM) {
                    return true;
                }
                return super.isCommandAvailable(command);
            }

            @Override
            public void seekToNext() {
                TransportCallback cb = transportCallback;
                if (cb != null) {
                    cb.onNextRequested();
                }
            }

            @Override
            public void seekToNextMediaItem() {
                seekToNext();
            }

            @Override
            public void seekToPrevious() {
                if (exoPlayer.getCurrentPosition() > 3000) {
                    exoPlayer.seekTo(0);
                    return;
                }
                TransportCallback cb = transportCallback;
                if (cb != null) {
                    cb.onPrevRequested();
                }
            }

            @Override
            public void seekToPreviousMediaItem() {
                seekToPrevious();
            }
        };

        mediaSession = new MediaSession.Builder(this, sessionPlayer).build();
    }

    @Nullable
    @Override
    public MediaSession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return mediaSession;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        if (exoPlayer != null && (!exoPlayer.getPlayWhenReady() || exoPlayer.getMediaItemCount() == 0)) {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (mediaSession != null) {
            mediaSession.release();
            mediaSession = null;
        }
        if (exoPlayer != null) {
            exoPlayer.release();
            exoPlayer = null;
        }
        super.onDestroy();
    }
}
