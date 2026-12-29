"""Execute one approved Python skill in the private Android worker process."""

import importlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import sys
import traceback


class OutputLimit(BaseException):
    pass


class LimitedOutput(io.BytesIO):
    def __init__(self, limit):
        super().__init__()
        self.limit = limit
        self.truncated = False

    def write(self, data):
        left = self.limit - self.tell()
        if len(data) > left:
            super().write(data[:left])
            self.truncated = True
            raise OutputLimit()
        return super().write(data)


def execute(raw):
    request = json.loads(raw)
    skill = Path(request["skillDir"]).resolve(strict=True)
    work = Path(request["workDir"]).resolve(strict=True)
    scripts = (skill / "scripts").resolve(strict=True)
    if not scripts.is_relative_to(skill):
        raise ValueError("Invalid scripts directory")
    args = request["args"]
    if not args:
        raise ValueError("Expected a Python script or module")
    module = args[0] == "-m"
    if module:
        if len(args) < 2 or not re.fullmatch(r"[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*", args[1]):
            raise ValueError("Invalid skill module")
        target = args[1]
        path = scripts.joinpath(*target.split("."))
        entry = path / "__main__.py" if path.is_dir() else path.with_suffix(".py")
    else:
        entry = skill / args[0].replace("\\", "/")
    entry = entry.resolve(strict=True)
    if not entry.is_relative_to(scripts) or entry.suffix != ".py" or not entry.is_file():
        raise ValueError("Choose a .py file inside the installed skill's scripts directory")

    limit = max(1024, min(1048576, request["maxOutputBytes"]))
    out, err = LimitedOutput(limit), LimitedOutput(limit)
    saved = sys.stdin, sys.stdout, sys.stderr, sys.argv, sys.path, sys.dont_write_bytecode
    cwd, env, prior_modules = os.getcwd(), dict(os.environ), sys.modules.copy()
    status = 0
    try:
        os.chdir(work)
        os.environ.update(COPAS_SKILL_DIR=str(skill), COPAS_PROJECT_DIR=str(work),
                          COPAS_PROJECT_ID=request["projectId"], COPAS_SKILL_ID=request["skillId"],
                          PYTHONPATH=str(scripts), PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
        sys.dont_write_bytecode = True
        importlib.invalidate_caches()
        sys.path = [str(scripts)] + ([] if module else [str(entry.parent)]) + [p for p in sys.path if p]
        sys.argv = [str(entry)] + args[2 if module else 1:]
        sys.stdin = io.TextIOWrapper(io.BytesIO(request["stdin"].encode()), encoding="utf-8")
        stdout = sys.stdout = io.TextIOWrapper(out, encoding="utf-8", write_through=True)
        stderr = sys.stderr = io.TextIOWrapper(err, encoding="utf-8", write_through=True)
        try:
            if module:
                runpy.run_module(target, run_name="__main__", alter_sys=True)
            else:
                runpy.run_path(str(entry), run_name="__main__")
        except SystemExit as exc:
            status = exc.code if isinstance(exc.code, int) else 0 if exc.code is None else 1
            if exc.code is not None and not isinstance(exc.code, int):
                print(str(exc.code), file=stderr)
        except OutputLimit:
            raise
        except BaseException:
            status = 1
            traceback.print_exc(file=stderr)
    except OutputLimit:
        status = 1
    finally:
        sys.stdin, sys.stdout, sys.stderr, sys.argv, sys.path, sys.dont_write_bytecode = saved
        os.chdir(cwd)
        for key in set(os.environ) - env.keys():
            del os.environ[key]
        os.environ.update(env)
        # Do not reuse project-specific modules across calls or reinstalls.
        roots = (str(skill) + os.sep, str(work) + os.sep)
        for name, mod in list(sys.modules.items()):
            if mod is prior_modules.get(name):
                continue
            if str(getattr(mod, "__file__", "")).startswith(roots):
                if name in prior_modules:
                    sys.modules[name] = prior_modules[name]
                else:
                    sys.modules.pop(name, None)
    return json.dumps(dict(exit_code=status, stdout=out.getvalue().decode("utf-8", "replace"),
                           stderr=err.getvalue().decode("utf-8", "replace"),
                           truncated=out.truncated or err.truncated, timed_out=False))
