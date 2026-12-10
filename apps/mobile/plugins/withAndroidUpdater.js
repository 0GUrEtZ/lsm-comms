const fs = require("node:fs");
const path = require("node:path");
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withMainApplication,
} = require("@expo/config-plugins");

const FILE_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
  <cache-path name="lsm_updates" path="updates/" />
</paths>
`;

function buildLsmUpdaterModuleKt(packageName) {
  return `package ${packageName}

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.WindowManager
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

class LsmUpdaterModule(reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "LsmUpdater"

  @ReactMethod
  fun addListener(eventName: String) {
    // Required for React Native NativeEventEmitter
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    // Required for React Native NativeEventEmitter
  }

  @ReactMethod
  fun setKeepScreenOn(enabled: Boolean) {
    val activity = reactApplicationContext.currentActivity ?: return
    activity.runOnUiThread {
      if (enabled) {
        activity.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        activity.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }
  }

  private fun emitProgress(downloadedBytes: Long, totalBytes: Long) {
    val ctx = reactApplicationContext
    if (!ctx.hasActiveReactInstance()) return
    val percent = if (totalBytes > 0L) {
      ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
    } else {
      0
    }
    val map = Arguments.createMap().apply {
      putDouble("downloadedBytes", downloadedBytes.toDouble())
      putDouble("totalBytes", totalBytes.toDouble())
      putInt("percent", percent)
    }
    ctx
      .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit("lsmUpdaterProgress", map)
  }

  @ReactMethod
  fun getAppVersionInfo(promise: Promise) {
    try {
      val ctx = reactApplicationContext
      val pm = ctx.packageManager
      val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(
          ctx.packageName,
          android.content.pm.PackageManager.PackageInfoFlags.of(0L),
        )
      } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(ctx.packageName, 0)
      }
      val versionCode = PackageInfoCompat.getLongVersionCode(pkgInfo).toInt()
      val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a"
      val res = Arguments.createMap().apply {
        putString("versionName", pkgInfo.versionName ?: "0.1.0")
        putInt("versionCode", versionCode)
        putString("packageName", ctx.packageName)
        putString("abi", abi)
      }
      promise.resolve(res)
    } catch (e: Exception) {
      promise.reject("VERSION_INFO_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun canInstallPackages(promise: Promise) {
    try {
      val allowed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        reactApplicationContext.packageManager.canRequestPackageInstalls()
      } else {
        true
      }
      promise.resolve(allowed)
    } catch (e: Exception) {
      promise.reject("PERMISSION_CHECK_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun openInstallPermissionSettings(promise: Promise) {
    try {
      val ctx = reactApplicationContext
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:\${ctx.packageName}"),
        )
      } else {
        Intent(Settings.ACTION_SECURITY_SETTINGS)
      }
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      ctx.startActivity(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("OPEN_SETTINGS_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun downloadAndVerifyApk(
    urlString: String,
    fileName: String,
    expectedSha256: String,
    promise: Promise,
  ) {
    Thread {
      var tempFile: File? = null
      try {
        val updatesDir = File(reactApplicationContext.cacheDir, "updates").apply { mkdirs() }
        updatesDir.listFiles()?.forEach { it.delete() }
        val safeName = fileName.replace(Regex("[^a-zA-Z0-9._-]"), "_").ifBlank { "update.apk" }
        val finalFile = File(updatesDir, safeName)
        tempFile = File(updatesDir, "$safeName.part")
        if (tempFile.exists()) tempFile.delete()

        var currentUrl = URL(urlString)
        var conn: HttpURLConnection
        var redirects = 0
        while (true) {
          conn = (currentUrl.openConnection() as HttpURLConnection).apply {
            connectTimeout = 15000
            readTimeout = 60000
            instanceFollowRedirects = false
            requestMethod = "GET"
          }
          val code = conn.responseCode
          if (code in 300..399 && redirects < 5) {
            val location = conn.getHeaderField("Location") ?: break
            conn.disconnect()
            currentUrl = URL(currentUrl, location)
            redirects++
            continue
          }
          break
        }

        val status = conn.responseCode
        if (status !in 200..299) {
          conn.disconnect()
          promise.reject("DOWNLOAD_HTTP_ERROR", "Сервер вернул HTTP $status")
          return@Thread
        }

        val totalBytes = conn.contentLengthLong
        val digest = MessageDigest.getInstance("SHA-256")
        var downloadedBytes = 0L
        var lastEmitMs = 0L

        conn.inputStream.use { input ->
          FileOutputStream(tempFile).use { output ->
            val buf = ByteArray(64 * 1024)
            while (true) {
              val read = input.read(buf)
              if (read == -1) break
              output.write(buf, 0, read)
              digest.update(buf, 0, read)
              downloadedBytes += read

              val now = System.currentTimeMillis()
              if (now - lastEmitMs >= 150L) {
                lastEmitMs = now
                emitProgress(downloadedBytes, totalBytes)
              }
            }
            output.flush()
          }
        }
        conn.disconnect()
        emitProgress(downloadedBytes, if (totalBytes > 0L) totalBytes else downloadedBytes)

        val actualSha256 = digest.digest().joinToString("") { "%02x".format(it) }.lowercase()
        val expectedNormalized = expectedSha256.trim().lowercase()
        if (actualSha256 != expectedNormalized) {
          tempFile.delete()
          promise.reject(
            "SHA256_MISMATCH",
            "Контрольная сумма SHA-256 не совпадает ($actualSha256 != $expectedNormalized)",
          )
          return@Thread
        }

        if (finalFile.exists()) finalFile.delete()
        if (!tempFile.renameTo(finalFile)) {
          tempFile.copyTo(finalFile, overwrite = true)
          tempFile.delete()
        }

        val result = Arguments.createMap().apply {
          putString("filePath", finalFile.absolutePath)
          putString("sha256", actualSha256)
          putDouble("sizeBytes", downloadedBytes.toDouble())
        }
        promise.resolve(result)
      } catch (e: Exception) {
        tempFile?.delete()
        promise.reject("DOWNLOAD_FAILED", e.message ?: "Ошибка загрузки APK", e)
      }
    }.start()
  }

  @ReactMethod
  fun installApk(filePath: String, promise: Promise) {
    try {
      val ctx = reactApplicationContext
      val updatesDir = File(ctx.cacheDir, "updates").canonicalFile
      val apkFile = File(filePath).canonicalFile
      if (!apkFile.path.startsWith(updatesDir.path) || !apkFile.exists()) {
        promise.reject("APK_NOT_FOUND", "Проверенный файл APK не найден")
        return
      }

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !ctx.packageManager.canRequestPackageInstalls()) {
        promise.reject(
          "INSTALL_PERMISSION_REQUIRED",
          "Разрешите установку приложений из этого источника в настройках Android",
        )
        return
      }

      val uri = FileProvider.getUriForFile(ctx, "\${ctx.packageName}.lsmupdater.fileprovider", apkFile)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      ctx.startActivity(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("INSTALL_FAILED", e.message ?: "Не удалось запустить установку APK", e)
    }
  }
}
`;
}

function buildLsmUpdaterPackageKt(packageName) {
  return `package ${packageName}

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class LsmUpdaterPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(LsmUpdaterModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
`;
}

function withAndroidUpdater(config) {
  const pkgName = config.android?.package || "dev.countryclub.lsmcomms";

  config = withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    manifest["uses-permission"] = manifest["uses-permission"] || [];
    const reqInstall = "android.permission.REQUEST_INSTALL_PACKAGES";
    const hasPerm = manifest["uses-permission"].some(
      (p) => p?.$?.["android:name"] === reqInstall,
    );
    if (!hasPerm) {
      manifest["uses-permission"].push({ $: { "android:name": reqInstall } });
    }

    const appNode = manifest.application?.[0];
    if (appNode) {
      appNode.provider = appNode.provider || [];
      const authority = "${applicationId}.lsmupdater.fileprovider";
      const hasProvider = appNode.provider.some(
        (p) => p?.$?.["android:authorities"] === authority,
      );
      if (!hasProvider) {
        appNode.provider.push({
          $: {
            "android:name": "androidx.core.content.FileProvider",
            "android:authorities": authority,
            "android:exported": "false",
            "android:grantUriPermissions": "true",
          },
          "meta-data": [
            {
              $: {
                "android:name": "android.support.FILE_PROVIDER_PATHS",
                "android:resource": "@xml/lsm_updater_file_paths",
              },
            },
          ],
        });
      }
    }
    return cfg;
  });

  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const projectRoot = cfg.modRequest.platformProjectRoot;
      const xmlDir = path.join(projectRoot, "app/src/main/res/xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "lsm_updater_file_paths.xml"), FILE_PATHS_XML, "utf8");

      const javaDir = path.join(projectRoot, "app/src/main/java", ...pkgName.split("."));
      fs.mkdirSync(javaDir, { recursive: true });
      fs.writeFileSync(
        path.join(javaDir, "LsmUpdaterModule.kt"),
        buildLsmUpdaterModuleKt(pkgName),
        "utf8",
      );
      fs.writeFileSync(
        path.join(javaDir, "LsmUpdaterPackage.kt"),
        buildLsmUpdaterPackageKt(pkgName),
        "utf8",
      );
      return cfg;
    },
  ]);

  config = withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (!src.includes("add(LsmUpdaterPackage())")) {
      src = src.replace(
        /(PackageList\(this\)\.packages\.apply\s*\{)/,
        "$1\n              add(LsmUpdaterPackage())",
      );
      cfg.modResults.contents = src;
    }
    return cfg;
  });

  config = withAppBuildGradle(config, (cfg) => {
    let gradle = cfg.modResults.contents;
    if (!gradle.includes("LSM_ANDROID_KEYSTORE_PATH")) {
      gradle = gradle.replace(
        /(signingConfigs\s*\{[\s\S]*?debug\s*\{[\s\S]*?\})/,
        `$1
        release {
            def lsmKsPath = System.getenv("LSM_ANDROID_KEYSTORE_PATH")
            if (lsmKsPath) {
                storeFile file(lsmKsPath)
                storePassword System.getenv("LSM_ANDROID_KEYSTORE_PASSWORD") ?: ""
                keyAlias System.getenv("LSM_ANDROID_KEY_ALIAS") ?: "lsm-comms-pilot"
                keyPassword System.getenv("LSM_ANDROID_KEY_PASSWORD") ?: ""
            }
        }`,
      );
      gradle = gradle.replace(
        /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/,
        `$1signingConfig (System.getenv("LSM_ANDROID_KEYSTORE_PATH") && new File(System.getenv("LSM_ANDROID_KEYSTORE_PATH")).exists() ? signingConfigs.release : signingConfigs.debug)`,
      );
      cfg.modResults.contents = gradle;
    }
    return cfg;
  });

  return config;
}

module.exports = withAndroidUpdater;
