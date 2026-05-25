# 0002 - No Hosted Live Demo

## Status

Accepted.

## Context

A live demo would let visitors try Repo Hunter without cloning. But real hunts invoke AI CLI sessions that spend provider quota or money and take 15-45 minutes.

## Decision

Do not host a live demo. The local install path (`clone → install.sh → npm start`) is the only supported way to try Repo Hunter.

## Consequences

- Visitors must clone and run locally to see the product working.
- No risk of unbounded compute costs from public visitors.
- The README hero screenshot and synthesis examples must do the work of showing what the product looks like in use.
- Revisit if a safe read-only demo mode is added (pre-loaded runs, no hunt launch).
