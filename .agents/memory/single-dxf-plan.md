---
name: One DXF plan per database
description: Scope and behavior of the shared drawing plan.
---

The SQLite database has exactly one DXF drawing plan. All tracing points use that shared plan; replacing the plan does not delete or change point coordinates.

**Why:** The user specified that the plan file is unique for the current database.

**How to apply:** Store and retrieve the plan at database scope, not per branch or tree. Treat a replacement as a shared drawing change while preserving point records.
