package com.copastool.app

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Android native bridge for CopasTool:
 * - Storage Access Framework (SAF) folder picker and file operations
 * - Downloads directory file saver
 * - System file share intent
 */
object AndroidBridge {
    private const val INTERFACE_NAME = "AndroidBridge"
    private const val TAG = "CSTL-Android"
    private const val FOLDER_PICK_REQUEST = 0x4354
    private const val FILE_CREATE_REQUEST = 0x4355
    private val folderIoExecutor: ExecutorService = Executors.newCachedThreadPool()

    private var activity: Activity? = null
    private var mainWebView: WebView? = null
    private var pendingFolderPurpose: String? = null

    // Pending ACTION_CREATE_DOCUMENT (Save As), base64 ditahan sampai user
    // menutup dialog, lalu ditulis di folderIoExecutor.
    @Volatile private var pendingFileCreateCallId = -1
    @Volatile private var pendingFileCreateBase64: String? = null

    internal fun log(message: String) {
        Log.i(TAG, message)
    }

    /** Attach the JS bridge to the main, trusted webview. Called once. */
    @JvmStatic
    fun attach(mainActivity: AppCompatActivity, mainWebView: WebView) {
        activity = mainActivity
        this.mainWebView = mainWebView
        val bridge = Bridge()
        mainWebView.addJavascriptInterface(bridge, INTERFACE_NAME)
        log("bridge attached")
    }

    @JvmStatic
    fun onActivityPaused() {}

    @JvmStatic
    fun onActivityResumed() {}

    @JvmStatic
    fun onDestroy() {}

    class Bridge {
        @JavascriptInterface fun resumeMainWebView(): String = "ok"

        @JavascriptInterface fun pickFolder(purpose: String): String = try { AndroidBridge.pickFolder(purpose) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }
        @JavascriptInterface fun listTreeFiles(treeUri: String): String = try { AndroidBridge.listTreeFiles(treeUri) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }
        @JavascriptInterface fun readTreeFile(treeUri: String, documentId: String): String = try { AndroidBridge.readTreeFile(treeUri, documentId) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }
        @JavascriptInterface fun writeTreeFile(treeUri: String, name: String, base64Data: String): String = try { AndroidBridge.writeTreeFile(treeUri, name, base64Data) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }
        @JavascriptInterface fun listTreeFilesAsync(treeUri: String, callId: Int): String = try { AndroidBridge.listTreeFilesAsync(treeUri, callId) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }
        @JavascriptInterface fun readTreeFileAsync(treeUri: String, documentId: String, callId: Int): String = try { AndroidBridge.readTreeFileAsync(treeUri, documentId, callId) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }
        @JavascriptInterface fun writeTreeFileAsync(treeUri: String, name: String, base64Data: String, callId: Int): String = try { AndroidBridge.writeTreeFileAsync(treeUri, name, base64Data, callId) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }
        @JavascriptInterface fun createFileAsync(defaultName: String, mimeType: String, base64Data: String, callId: Int): String = try { AndroidBridge.createFileAsync(defaultName, mimeType, base64Data, callId) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }

        @JavascriptInterface fun saveFileToDownloads(filename: String, base64Data: String): String =
            try { AndroidBridge.saveFileToDownloads(filename, base64Data) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }

        @JavascriptInterface fun shareFile(filename: String, base64Data: String, mimeType: String): String =
            try { AndroidBridge.shareFile(filename, base64Data, mimeType) } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }

        @JavascriptInterface fun hasAllFilesAccess(): Boolean = AndroidBridge.hasAllFilesAccess()

        @JavascriptInterface fun requestAllFilesAccess(): String =
            try { AndroidBridge.requestAllFilesAccess() } catch (t: Throwable) { "__CSTL_ERROR__ " + (t.message ?: "error") }

        @JavascriptInterface fun log(message: String): String {
            AndroidBridge.log("[app] $message")
            return "ok"
        }
    }

    /// Scoped storage blocks raw paths on Android 11+, and the game engine reads
    /// folders with plain file APIs, so it needs All files access.
    @JvmStatic
    fun hasAllFilesAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Environment.isExternalStorageManager() else true

    @JvmStatic
    fun requestAllFilesAccess(): String {
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return "ok"
        if (Environment.isExternalStorageManager()) return "ok"
        act.runOnUiThread {
            try {
                act.startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:" + act.packageName)
                    )
                )
            } catch (t: Throwable) {
                log("all files access intent failed: " + (t.message ?: "error"))
            }
        }
        return "ok"
    }

    @JvmStatic
    fun saveFileToDownloads(filename: String, base64Data: String): String {
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        return try {
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            val mimeType = mimeTypeFor(filename)

            var saved = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, filename)
                    put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                }
                val resolver = act.contentResolver
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    resolver.openOutputStream(uri)?.use { stream ->
                        stream.write(bytes)
                        stream.flush()
                    }
                    saved = true
                }
            } else {
                val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                if (!dir.exists()) dir.mkdirs()
                val file = File(dir, filename)
                file.writeBytes(bytes)
                android.media.MediaScannerConnection.scanFile(act, arrayOf(file.absolutePath), arrayOf(mimeType), null)
                saved = true
            }

            if (saved) {
                act.runOnUiThread {
                    Toast.makeText(act, "Disimpan di folder Download: $filename", Toast.LENGTH_LONG).show()
                }
                "ok"
            } else {
                "__CSTL_ERROR__ Failed to insert file into MediaStore"
            }
        } catch (t: Throwable) {
            Log.e(TAG, "saveFileToDownloads error", t)
            "__CSTL_ERROR__ " + (t.message ?: "Unknown error")
        }
    }

    @JvmStatic
    fun shareFile(filename: String, base64Data: String, mimeTypeInput: String): String {
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        return try {
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            val mimeType = if (mimeTypeInput.isNotBlank()) mimeTypeInput else "application/octet-stream"
            val cacheFile = File(act.cacheDir, filename)
            cacheFile.writeBytes(bytes)
            val uri = FileProvider.getUriForFile(
                act,
                "${act.packageName}.fileprovider",
                cacheFile
            )
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            act.startActivity(Intent.createChooser(intent, "Simpan / Bagikan $filename"))
            "ok"
        } catch (t: Throwable) {
            Log.e(TAG, "shareFile error", t)
            "__CSTL_ERROR__ " + (t.message ?: "Unknown error")
        }
    }

    @JvmStatic
    fun pickFolder(purpose: String): String {
        if (purpose !in setOf("import", "backup", "restore", "game", "export")) return "__CSTL_ERROR__ Invalid folder action"
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        act.runOnUiThread {
            try {
                pendingFolderPurpose = purpose
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(
                        Intent.FLAG_GRANT_READ_URI_PERMISSION or
                            Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                    )
                }
                act.startActivityForResult(intent, FOLDER_PICK_REQUEST)
            } catch (t: Throwable) {
                pendingFolderPurpose = null
                deliverFolderPick(null, purpose)
                log("folder picker failed: ${t.message}")
            }
        }
        return "ok"
    }

    @JvmStatic
    fun onFolderPickerResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode == FILE_CREATE_REQUEST) {
            handleFileCreateResult(resultCode, data)
            return true
        }
        if (requestCode != FOLDER_PICK_REQUEST) return false
        val purpose = pendingFolderPurpose ?: ""
        pendingFolderPurpose = null
        val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (uri != null) {
            try {
                val flags = data?.flags?.and(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                ) ?: (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                activity?.contentResolver?.takePersistableUriPermission(uri, flags)
            } catch (t: Throwable) {
                log("persist folder permission failed: ${t.message}")
            }
        }
        deliverFolderPick(uri?.toString(), purpose)
        return true
    }

    /** Mode "Selalu tanya lokasi simpan": ACTION_CREATE_DOCUMENT menampilkan
     * picker buat-file dengan kolom nama, lalu data langsung ditulis ke URI
     * hasilnya. Hasil dikirim balik lewat deliverFolderIo(callId, ...). */
    @JvmStatic
    fun createFileAsync(defaultName: String, mimeType: String, base64Data: String, callId: Int): String {
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        act.runOnUiThread {
            try {
                pendingFileCreateCallId = callId
                pendingFileCreateBase64 = base64Data
                val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    setType(if (mimeType.isNotBlank()) mimeType else "application/octet-stream")
                    putExtra(Intent.EXTRA_TITLE, defaultName)
                }
                act.startActivityForResult(intent, FILE_CREATE_REQUEST)
            } catch (t: Throwable) {
                pendingFileCreateCallId = -1
                pendingFileCreateBase64 = null
                deliverFolderIo(callId, "__CSTL_ERROR__ ${t.message ?: "Could not open the file picker"}")
            }
        }
        return "ok"
    }

    private fun handleFileCreateResult(resultCode: Int, data: Intent?) {
        val callId = pendingFileCreateCallId
        val base64 = pendingFileCreateBase64
        pendingFileCreateCallId = -1
        pendingFileCreateBase64 = null
        if (callId < 0) return
        val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (uri == null) {
            deliverFolderIo(callId, "__CSTL_ERROR__ cancelled")
            return
        }
        folderIoExecutor.execute {
            var result: String
            try {
                val resolver = activity?.contentResolver
                if (resolver == null) {
                    result = "__CSTL_ERROR__ Activity not attached"
                } else {
                    val stream = resolver.openOutputStream(uri, "wt")
                    if (stream == null) {
                        result = "__CSTL_ERROR__ Provider did not open the created document"
                    } else {
                        stream.use { it.write(Base64.decode(base64 ?: "", Base64.DEFAULT)) }
                        result = "ok"
                    }
                }
            } catch (t: Throwable) {
                result = "__CSTL_ERROR__ ${t.message ?: "Could not write the created document"}"
            }
            deliverFolderIo(callId, result)
        }
    }

    private fun deliverFolderPick(uri: String?, purpose: String) {
        val main = mainWebView ?: return
        val uriArg = JSONObject.quote(uri ?: "")
        val purposeArg = JSONObject.quote(purpose)
        main.post {
            try {
                main.evaluateJavascript(
                    "window.__cstlAndroidDirectoryPicked && window.__cstlAndroidDirectoryPicked($uriArg, $purposeArg);",
                    null
                )
            } catch (t: Throwable) {
                log("deliver folder picker result failed: ${t.message}")
            }
        }
    }

    private fun deliverFolderIo(callId: Int, result: String) {
        val main = mainWebView ?: return
        val resultArg = JSONObject.quote(result)
        main.post {
            try {
                main.evaluateJavascript(
                    "window.__cstlAndroidFileOperationFinished && window.__cstlAndroidFileOperationFinished($callId, $resultArg);",
                    null
                )
            } catch (t: Throwable) {
                log("deliver folder I/O result failed: ${t.message}")
            }
        }
    }

    private fun runFolderIoAsync(callId: Int, operation: () -> String): String {
        return try {
            folderIoExecutor.execute {
                val result = try { operation() } catch (t: Throwable) {
                    "__CSTL_ERROR__ ${t.message ?: "Android folder operation failed"}"
                }
                deliverFolderIo(callId, result)
            }
            "ok"
        } catch (t: Throwable) {
            "__CSTL_ERROR__ ${t.message ?: "Could not start Android folder operation"}"
        }
    }

    @JvmStatic
    fun listTreeFilesAsync(rawTreeUri: String, callId: Int): String =
        runFolderIoAsync(callId) { listTreeFiles(rawTreeUri) }

    @JvmStatic
    fun readTreeFileAsync(rawTreeUri: String, documentId: String, callId: Int): String =
        runFolderIoAsync(callId) { readTreeFile(rawTreeUri, documentId) }

    @JvmStatic
    fun writeTreeFileAsync(rawTreeUri: String, name: String, base64Data: String, callId: Int): String =
        runFolderIoAsync(callId) { writeTreeFile(rawTreeUri, name, base64Data) }

    @JvmStatic
    fun listTreeFiles(rawTreeUri: String): String {
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        return try {
            val treeUri = Uri.parse(rawTreeUri)
            val result = org.json.JSONArray()
            val resolver = act.contentResolver
            val columns = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE
            )
            fun visit(parentId: String, relativeDir: String, depth: Int) {
                if (depth > 32) return
                val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
                resolver.query(childrenUri, columns, null, null, null)?.use { cursor ->
                    val idCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                    val nameCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                    val mimeCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
                    val sizeCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
                    while (cursor.moveToNext()) {
                        val id = cursor.getString(idCol) ?: continue
                        val name = cursor.getString(nameCol) ?: continue
                        val mime = cursor.getString(mimeCol) ?: ""
                        val path = if (relativeDir.isEmpty()) name else "$relativeDir/$name"
                        if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                            visit(id, path, depth + 1)
                        } else {
                            val entry = JSONObject().put("name", name).put("relativePath", path).put("documentId", id)
                            if (sizeCol >= 0 && !cursor.isNull(sizeCol)) entry.put("size", cursor.getLong(sizeCol))
                            result.put(entry)
                        }
                    }
                }
            }
            visit(DocumentsContract.getTreeDocumentId(treeUri), "", 0)
            result.toString()
        } catch (t: Throwable) {
            "__CSTL_ERROR__ ${t.message ?: "Could not list selected folder"}"
        }
    }

    @JvmStatic
    fun readTreeFile(rawTreeUri: String, documentId: String): String {
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        return try {
            val treeUri = Uri.parse(rawTreeUri)
            val uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, documentId)
            val output = ByteArrayOutputStream()
            act.contentResolver.openInputStream(uri)?.use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    output.write(buffer, 0, count)
                }
            } ?: return "__CSTL_ERROR__ Provider did not open the selected file"
            Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
        } catch (t: Throwable) {
            "__CSTL_ERROR__ ${t.message ?: "Could not read selected file"}"
        }
    }

    @JvmStatic
    fun writeTreeFile(rawTreeUri: String, rawName: String, base64Data: String): String {
        val act = activity ?: return "__CSTL_ERROR__ Activity not attached"
        val name = rawName.substringAfterLast('/').substringAfterLast('\\').trim()
        if (name.isEmpty() || name.any { it in "\\/:*?\"<>|" }) return "__CSTL_ERROR__ Invalid backup filename"
        return try {
            val treeUri = Uri.parse(rawTreeUri)
            val rootId = DocumentsContract.getTreeDocumentId(treeUri)
            val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, rootId)
            val columns = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE
            )
            var targetUri: Uri? = null
            act.contentResolver.query(childrenUri, columns, null, null, null)?.use { cursor: Cursor ->
                val idCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                val nameCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val mimeCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
                while (cursor.moveToNext()) {
                    if (cursor.getString(nameCol) == name && cursor.getString(mimeCol) != DocumentsContract.Document.MIME_TYPE_DIR) {
                        targetUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, cursor.getString(idCol))
                        break
                    }
                }
            }
            if (targetUri == null) {
                targetUri = DocumentsContract.createDocument(
                    act.contentResolver,
                    DocumentsContract.buildDocumentUriUsingTree(treeUri, rootId),
                    mimeTypeFor(name),
                    name
                )
            }
            val outputUri = targetUri ?: return "__CSTL_ERROR__ Could not create backup document"
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            act.contentResolver.openOutputStream(outputUri, "wt")?.use { it.write(bytes) }
                ?: return "__CSTL_ERROR__ Provider did not open the backup document"
            "ok"
        } catch (t: Throwable) {
            "__CSTL_ERROR__ ${t.message ?: "Could not write backup document"}"
        }
    }

    /** MIME dari ekstensi nama file, dipakai MediaStore (Downloads) dan
     * SAF createDocument agar export .epub/.zip tidak terdaftar sebagai JSON. */
    private fun mimeTypeFor(filename: String): String = when {
        filename.endsWith(".zip", true) -> "application/zip"
        filename.endsWith(".epub", true) -> "application/epub+zip"
        filename.endsWith(".json", true) -> "application/json"
        filename.endsWith(".txt", true) -> "text/plain"
        filename.endsWith(".cstl", true) || filename.endsWith(".copas", true) -> "application/json"
        else -> "application/octet-stream"
    }

}
