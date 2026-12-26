---
description: Review the project with a chosen model — /review <model-name> [focus]
---

Parse $ARGUMENTS: the first token is the name of a model to use for the review (the review tool fuzzy-matches it against the server's model list), and the remaining tokens are the review focus. If $ARGUMENTS is empty or names no model, ask the user which model to review with and stop.

Then call the `review` tool with { model: "<first token>", focus: "<remaining tokens>" }. Leave focus empty if no focus tokens were given.

The `review` tool BLOCKS until the review finishes and returns structured findings. After the findings return, summarize them for the user — do NOT implement fixes automatically. Wait for the user's explicit request or approval before changing anything in the project.
