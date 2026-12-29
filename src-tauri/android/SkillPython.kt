package com.copastool.app

import android.app.Activity
import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.os.Process
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Tauri invokes this plugin through the main-window Rust command. Only
 * a temporary file name crosses Binder, even for megabyte-sized tool I/O. */
@TauriPlugin
class SkillPythonPlugin(activity: Activity) : Plugin(activity) {
    private val app = activity.applicationContext
    private val worker = Executors.newSingleThreadExecutor()

    @Command
    fun execute(invoke: Invoke) {
        worker.execute {
            var job: File? = null
            try {
                val file = File.createTempFile("copas-skill-", ".json", app.cacheDir)
                job = file
                file.writeText(invoke.getRawArgs())
                val uri = Uri.parse("content://" + app.packageName + ".skillpython")
                val client = app.contentResolver.acquireUnstableContentProviderClient(uri)
                    ?: error("Python worker unavailable")
                try {
                    client.call("execute", file.name, null)
                } catch (e: android.os.RemoteException) {
                    if (!File(file.path + ".timeout").exists()) throw e
                } finally {
                    client.close()
                }
                if (File(file.path + ".timeout").exists()) {
                    invoke.resolve(JSObject("""{"exit_code":null,"stdout":"","stderr":"","timed_out":true,"truncated":false}"""))
                } else {
                    invoke.resolve(JSObject(File(file.path + ".out").readText()))
                }
            } catch (e: Exception) {
                invoke.reject(e.message ?: "Android Python tool failed")
            } finally {
                job?.let {
                    File(it.path + ".timeout").delete()
                    File(it.path + ".out").delete()
                    it.delete()
                }
            }
        }
    }
}

/** Private :skills process. CPython's stdio, cwd and import path are
 * process-wide. Serialize calls and keep them outside the editor process. */
class SkillPythonProvider : ContentProvider() {
    private val timer = Executors.newSingleThreadScheduledExecutor()
    override fun onCreate() = true

    @Synchronized
    override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
        require(method == "execute" && Binder.getCallingUid() == Process.myUid())
        require(arg != null && Regex("""copas-skill-[0-9-]+\.json""").matches(arg))
        val app = requireNotNull(context).applicationContext
        val file = File(app.cacheDir, arg)
        val raw = file.readText()
        val timeout = JSONObject(raw).getLong("timeoutMs").coerceIn(100, 300000)
        val deadline = timer.schedule({
            try {
                File(file.path + ".timeout").createNewFile()
            } finally {
                // An uncooperative Python extension cannot block the editor.
                Process.killProcess(Process.myPid())
            }
        }, timeout, TimeUnit.MILLISECONDS)
        try {
            if (!Python.isStarted()) Python.start(AndroidPlatform(app))
            val runner = Python.getInstance().getModule("copas_runner")
            val output = runner.callAttr("execute", raw).toString()
            File(file.path + ".out").writeText(output)
        } catch (e: Throwable) {
            File(file.path + ".out").writeText(JSONObject()
                .put("exit_code", 1).put("stdout", "").put("stderr", e.message ?: "Python startup failed")
                .put("truncated", false).put("timed_out", false).toString())
        } finally {
            deadline.cancel(false)
        }
        return Bundle.EMPTY
    }

    override fun getType(uri: Uri): String? = null
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
}
