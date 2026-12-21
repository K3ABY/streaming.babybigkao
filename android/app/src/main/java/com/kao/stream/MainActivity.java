package com.kao.stream;

import android.os.Bundle;

import androidx.media3.common.util.UnstableApi;

import com.getcapacitor.BridgeActivity;
import com.kao.stream.audio.NativeAudioPlugin;

@UnstableApi
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeAudioPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
