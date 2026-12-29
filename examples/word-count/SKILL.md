---
name: word-count
description: Count whitespace-separated words and Unicode characters in a passage.
tools:
  - name: count_words
    command: python scripts/count_words.py
    description: Count words and characters without sending text to another service.
    schema:
      type: object
      properties:
        text:
          type: string
      required: [text]
---

Use `runSkillTool` with skill `word-count`, tool `count_words`, and the requested
passage in `input.text`. Report both counts. Words are separated by whitespace,
so the word count is approximate for languages written without spaces.
