# Visual Principles

Repo Hunter should look like a quiet research desk: dark, dense, readable content with ochre accents marking what matters.

## Hero Shot

- Category: product screenshot hero.
- Subject: the viewer with a selected run showing the synthesis and gem count.
- Demo data: real topic names are fine (they describe public searches). Avoid screenshots that show personal names in the synthesis body.
- Crop: wide desktop view, runs list on left, selected run detail on right.
- Caption: explain what the viewer shows — a synthesis of AI scout findings with curated gems.

## Screenshot System

- Theme: dark only (the product is dark-only).
- Aspect ratio: 1440 x 960 for desktop views.
- Captions should say what each image proves, not merely what it depicts.
- Never show private file paths, personal financial data, or credentials in screenshots.

## Social Preview

- Size: 2560 x 1280 source PNG, suitable for GitHub's 2:1 preview.
- Elements: project name in monospace, one positioning sentence, one real UI screenshot.
- Palette: bg `#0d0d0e`, text `#e8e8ed`, muted `#888892`, accent ochre `#c4a06c` — sampled from `viewer/style.css`.
- No badges, star requests, version numbers, or decorative AI imagery.

## Motion Artifact

The local trailer lives in `design/trailer/trailer.mp4` and is rendered from
`design/trailer/render-trailer.mjs`.

- Runtime: 40 seconds.
- First frame: product-forward at full opacity for GitHub's auto-generated
  video poster.
- Source material: existing screenshots and the local research-loop diagram.
- Embedding: upload the MP4 to GitHub user-attachments before adding a bare
  video URL to the README; relative MP4 paths do not render inline on GitHub.

Do not show a live hunt as if it finishes instantly. A real hunt takes 15-45
minutes, so motion should compress the workflow honestly around saved run
artifacts, not pretend the expensive part is instant.

## Diagram System

- Primary diagram: `design/diagrams/repo-hunter-loop.svg`.
- Type: logic map, not infrastructure chart.
- Purpose: show the product loop from bounded question to scout run to local
  evidence to viewer triage to the next hunt.

## Open Publication Decisions

- Live demo: defer. Hunts spend real provider quota; there is no safe sandbox mode.
- Custom domain: defer. A parked domain would signal more than the project currently offers. Revisit when the project reaches stable.
