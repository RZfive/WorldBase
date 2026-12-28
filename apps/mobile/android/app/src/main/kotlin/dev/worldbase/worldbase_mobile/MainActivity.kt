package dev.worldbase.worldbase_mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.os.PersistableBundle
import android.view.WindowManager
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    private var vaultFlag = false

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "worldbase/vault-privacy")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "visible" -> {
                        val flag = WindowManager.LayoutParams.FLAG_SECURE
                        if (call.arguments == true) {
                            if (window.attributes.flags and flag == 0) {
                                window.addFlags(flag)
                                vaultFlag = true
                            }
                        } else if (vaultFlag) {
                            window.clearFlags(flag)
                            vaultFlag = false
                        }
                        result.success(null)
                    }
                    "copy" -> {
                        val code = call.arguments as? String
                        if (code == null || !Regex("WBPQ1-[A-Za-z0-9_-]{86}").matches(code)) {
                            result.error("invalid", "Invalid recovery code", null)
                        } else {
                            val clip = ClipData.newPlainText("WorldBase", code)
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                                clip.description.extras = PersistableBundle().apply {
                                    putBoolean("android.content.extra.IS_SENSITIVE", true)
                                }
                            }
                            getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
                            result.success(null)
                        }
                    }
                    else -> result.notImplemented()
                }
            }
    }
}
