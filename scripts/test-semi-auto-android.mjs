import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const repo = resolve(import.meta.dirname, '..');
let checks = 0;

function snapshot(directory, base = directory) {
  const files = {};
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, snapshot(file, base));
    else files[file.slice(base.length)] = readFileSync(file, 'utf8');
  }
  return files;
}

function runFixture({ permission = '', staleActivity = '' } = {}) {
  const fixture = mkdtempSync(join(tmpdir(), 'copas-semi-android-'));
  const generated = join(fixture, 'src-tauri', 'gen', 'android');
  const packageDir = join(generated, 'app', 'src', 'main', 'java', 'com', 'copastool', 'app');
  const manifestPath = join(generated, 'app', 'src', 'main', 'AndroidManifest.xml');
  try {
    for (const directory of [join(fixture, 'scripts'), join(fixture, 'src-tauri', 'android'), packageDir]) {
      mkdirSync(directory, { recursive: true });
    }
    copyFileSync(join(repo, 'scripts', 'patch-android-bridge.mjs'), join(fixture, 'scripts', 'patch-android-bridge.mjs'));
    for (const file of ['AndroidBridge.kt', 'SkillPython.kt', 'copas_runner.py']) {
      copyFileSync(join(repo, 'src-tauri', 'android', file), join(fixture, 'src-tauri', 'android', file));
    }
    writeFileSync(join(generated, 'build.gradle.kts'), 'buildscript { dependencies { } }');
    writeFileSync(join(generated, 'app', 'build.gradle.kts'), 'plugins { id("com.android.application") }\nandroid { }');
    writeFileSync(join(packageDir, 'MainActivity.kt'), `package com.copastool.app
import android.os.Bundle
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
  }
}
`);
    writeFileSync(join(packageDir, 'AiOverlay.kt'), 'obsolete overlay');
    writeFileSync(join(packageDir, 'AutoCopasActivity.kt'), 'obsolete provider automation');
    writeFileSync(manifestPath, `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    ${permission}
    <application>
      <activity android:name=".MainActivity" android:exported="true" />
      ${staleActivity}
    </application>
</manifest>`);

    const patch = () => {
      const result = spawnSync(process.execPath, [join(fixture, 'scripts', 'patch-android-bridge.mjs')], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    };
    patch();
    const once = snapshot(generated);
    patch();
    assert.deepEqual(snapshot(generated), once, 'Repeated patching must preserve generated output');
    checks++;

    const manifest = readFileSync(manifestPath, 'utf8');
    for (const required of ['INTERNET', 'SYSTEM_ALERT_WINDOW', 'VIBRATE']) {
      assert.equal(manifest.split(`android.permission.${required}`).length - 1, 1, `${required} declared exactly once`);
      checks++;
    }
    assert.match(manifest, /android:name="\.MainActivity"[^>]*android:windowSoftInputMode="adjustResize"/);
    assert.doesNotMatch(manifest, /AutoCopasActivity/);
    assert.equal(existsSync(join(packageDir, 'AutoCopasActivity.kt')), false);
    assert.equal(existsSync(join(packageDir, 'AiOverlay.kt')), false);
    checks += 4;

    const bridge = readFileSync(join(packageDir, 'AndroidBridge.kt'), 'utf8');
    assert.equal(bridge, readFileSync(join(repo, 'src-tauri', 'android', 'AndroidBridge.kt'), 'utf8'));
    const main = readFileSync(join(packageDir, 'MainActivity.kt'), 'utf8');
    for (const lifecycle of ['attach(this, webView)', 'onActivityPaused()', 'onActivityResumed()', 'onDestroy()']) {
      assert.equal(main.split(`AndroidBridge.${lifecycle}`).length - 1, 1, `Lifecycle hook ${lifecycle} installed once`);
      checks++;
    }
    for (const forbidden of ['AutoCopasActivity', 'copasOpen(', 'copasEval(', 'copasPressEnter(', 'copasPasteIntoComposer(', 'AndroidAiOverlay']) {
      assert.equal(bridge.includes(forbidden), false, `Provider automation ${forbidden} stays absent`);
      checks++;
    }
    for (const method of ['showFloatingBubble', 'hideFloatingBubble', 'writeClipboardAndRestoreOverlay', 'cancelOverlayFocus', 'isAppInForeground']) {
      assert.ok(bridge.includes(`@JavascriptInterface fun ${method}(`), `Manual bubble bridge exports ${method}`);
      checks++;
    }
  } finally {
    assert.ok(fixture.startsWith(join(tmpdir(), 'copas-semi-android-')));
    rmSync(fixture, { recursive: true, force: true });
  }
}

runFixture();
runFixture({
  permission: '<uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW" />',
  staleActivity: '<activity android:name=".AutoCopasActivity" android:exported="false" />',
});
runFixture({
  permission: '<uses-permission android:name="android.permission.VIBRATE" />',
  staleActivity: '<activity android:exported="false" android:name="com.copastool.app.AutoCopasActivity"><intent-filter /></activity>',
});
console.log(`Semi-auto Android patch: ${checks} checks passed. Kotlin runtime and device interaction require the Android build/device gate.`);
