"""Minimal CopasTool Python skill. Uses only the standard library."""
import json
import sys

text = json.load(sys.stdin)["text"]
print(json.dumps({"words": len(text.split()), "characters": len(text)}))
