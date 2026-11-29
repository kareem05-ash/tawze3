package com.tawze3.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Local plugins must be registered BEFORE super.onCreate() (Capacitor loads the bridge there).
        registerPlugin(TawzeStoragePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
