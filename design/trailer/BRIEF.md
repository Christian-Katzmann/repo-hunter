# Repo Hunter Trailer Brief

## Goal

Produce a 30-60 second GitHub-native trailer that proves Repo Hunter is a real local research runner, not a hosted search promise.

## Shape

- Runtime: 40 seconds.
- Format: MP4, 1920 x 1080, no audio required.
- Motion: calm slide movement is enough; do not over-sell the product.
- First frame: product-forward at full opacity. GitHub uses frame 0 as the README poster when a video is embedded from the user-attachments CDN.

## Narrative

1. Repo Hunter starts from a bounded topic and budget.
2. AI scouts do the expensive exploration at the edge.
3. Every run writes inspectable local evidence under `digest/runs/<timestamp>/`.
4. The viewer turns raw scout output into synthesis, gems, notes, and next actions.
5. SQLite memory makes the next hunt smarter without becoming a hosted service.

## Visual Rules

- Use the existing dark viewer palette from `viewer/style.css`.
- Use real product screenshots from `design/screenshots/`.
- Keep the copy quiet and specific.
- No fake AI imagery, badges, star requests, abstract circuit art, or decorative charts.
- No fade-in from a blank or logo-only frame.

## Output

- `design/trailer/trailer.mp4`
- Source renderer: `design/trailer/render-trailer.mjs`
