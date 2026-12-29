"""Exercise the same Python entry point Chaquopy calls, without an Android SDK."""
import ast
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src-tauri/android"))
from copas_runner import execute


class AndroidPythonTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)

    def call(self, skill, *args, stdin="", limit=65536):
        return json.loads(execute(json.dumps({
            "skillDir": str(skill), "workDir": str(self.work), "skillId": "test",
            "projectId": "project.copas", "args": args, "stdin": stdin, "maxOutputBytes": limit,
        })))

    def test_bundled_python_311_syntax(self):
        for script in (ROOT / "builtin-skills").rglob("*.py"):
            with self.subTest(script=script):
                ast.parse(script.read_bytes(), filename=str(script), feature_version=(3, 11))

    def test_copas_project_roundtrip(self):
        skill = ROOT / "builtin-skills/copas-skill/Copas-Translate-Skill"
        project = self.work / "project.copas"
        project.write_text(json.dumps({"lines": [{"line_num": 1, "file": "sample", "message": "こんにちは"}]}))
        (self.work / "edits.jsonl").write_text(json.dumps({"line_num": 1, "trans_message": "Halo"}))
        result = self.call(skill, "-m", "cstl_translate.batch", "apply", "project.copas", "edits.jsonl")
        self.assertEqual(result["exit_code"], 0, result["stderr"])
        self.assertEqual(json.loads(project.read_text(encoding="utf8"))["lines"][0]["trans_message"], "Halo")
        self.assertNotIn("cstl_translate", sys.modules)

    def test_example(self):
        result = self.call(ROOT / "examples/word-count", "scripts/count_words.py", stdin='{"text":"Hello 世界"}')
        self.assertEqual(json.loads(result["stdout"]), {"words": 2, "characters": 8})

    def test_reinstalled_module_and_process_state(self):
        skill = self.work / "custom"
        package = skill / "scripts" / "sample_skill"
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("")
        (package / "__main__.py").write_text(
            "import os, sys\n"
            "from .helper import greeting\n"
            "print(greeting, sys.argv[1], os.environ['COPAS_PROJECT_ID'])\n"
            "os.environ['COPAS_TEST_TEMP'] = 'changed'\n"
        )
        before = os.environ.get("COPAS_TEST_TEMP")
        for word in ("first", "second"):
            (package / "helper.py").write_text(f"greeting = {word!r}")
            result = self.call(skill, "-m", "sample_skill", "argument")
            self.assertEqual(result["exit_code"], 0, result["stderr"])
            self.assertEqual(result["stdout"].strip(), f"{word} argument project.copas")
            self.assertEqual(os.environ.get("COPAS_TEST_TEMP"), before)
            self.assertNotIn("sample_skill.helper", sys.modules)

    def test_output_limits_and_cleanup(self):
        cwd = os.getcwd()
        script = self.work / "scripts/test.py"
        script.parent.mkdir()
        script.write_text("print('x' * 5000)")
        result = self.call(self.work, "scripts/test.py", limit=1024)
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["stdout"]), 1024)
        script.write_text("import sys; print('message', file=sys.stderr); sys.exit(3)")
        result = self.call(self.work, "scripts/test.py")
        self.assertEqual(result["exit_code"], 3)
        self.assertEqual(result["stderr"].strip(), "message")
        self.assertEqual(os.getcwd(), cwd)
        with self.assertRaises(ValueError):
            self.call(self.work, "-m", "not-a-module")
        with self.assertRaises(ValueError):
            self.call(self.work, str(Path(__file__).resolve()))


if __name__ == "__main__":
    unittest.main()
