# Fieldroom: from a shoot to a delivered album

The bridge lets Claude edit a photo. This folder uses it to take a whole shoot from the camera files to a finished
album, with a person or an agent making the choices and the code checking every step.

It has three parts:

- **A Node.js engine** (`*.mjs`) that runs the bridge server and is the only part that writes to Lightroom.
- **Python scripts** (`scripts/`) that measure pictures, propose edits and build review pages. They never write to
  Lightroom themselves; the few that need an edit call the engine.
- **A desktop app** (`Fieldroom.cmd`, tkinter) that puts the same steps behind buttons.

> Windows, Lightroom Classic and **Sony ARW** raw files only. It grew out of real shoots by one photographer: a working
> tool, not a packaged product.

## The path of a shoot

| Step | What happens | Writes to Lightroom |
|---|---|---|
| **Intake** | Lists the raw files, reads their embedded previews, groups them by session and burst | No |
| **Scout** | Finds faces, people and boards; measures light, focus, tilt and noise; proposes which frames of a burst to compare | No |
| **Cut** | You or the agent choose frames and give each one an intent and an edit, in `cut.json` | No |
| **Develop** | Makes a fresh virtual copy of each chosen frame, edits it, reads the settings back and renders a proof | Virtual copies |
| **Export** | Checks that nothing moved since the proof, groups the copies in collections, exports full-size JPEGs | Collections and history |
| **Review** | Each export is graded on at least three areas seen at 100%. A changed file needs a new review | No |
| **Deliver** | Builds a self-contained offline album with an index and checksums | No |

Photoshop finishing, AI Denoise trials, spot repairs and side-by-side style studies are optional branches of the same path.

## What keeps the photos safe

- **Originals are never edited.** Each run works on new virtual copies, and checks path, identifier and catalog before
  every write.
- **Every write is journaled.** A marker is saved before it and the result after it. A finished step is never sent
  twice, and a run that was cut off stops and asks for an inspection instead of trying again.
- **What was asked is read back.** Settings, masks, crop and noise reduction are compared with the plan before and after
  the proof is rendered.
- **A review belongs to one file.** Grades are tied to the SHA-256 of the exact JPEG. If the export changes, the grade no
  longer counts.
- **Measurements only suggest.** A score can send a frame to inspection. It cannot reject one or call one a favorite.
- **Files with GPS data are refused** when the album is built.

## Try it

Build the server first (see the [main README](../README.md#development)), and have Lightroom open with the bridge plugin
running. Then, in PowerShell, from this folder:

```powershell
python -m pip install -r requirements.txt
python scripts\subjects.py install      # face and object detectors, about 36 MB, checked by SHA-256

python scripts\workflow.py .local\trip --from-raw "D:\Trip" --catalog "D:\Catalogs\Travel.lrcat"
node studio.mjs project .local\trip check      # dry run: what Lightroom already has
```

The first command creates the project, scans the shoot and writes `Workflow.html`, the page to start from. Run
`python scripts\workflow.py .local\trip` again after each decision to go on. `Fieldroom.cmd` opens the desktop app, and
`node studio.mjs` lists the Lightroom commands.

A frame in `cut.json` looks like this once it is chosen:

```json
{
  "key": "…", "label": "DSC00001", "chapter": "Morning", "decision": "select", "tags": ["story"],
  "intent": "Keep the low sun. Open the shaded side of the face a little.",
  "edit": {
    "set": { "Exposure2012": 0.3, "Highlights2012": -40 },
    "masks": [{ "kind": "subject", "name": "Face light", "set": { "exposure": 0.2 } }]
  }
}
```

Keep the project folder: it holds the only record of what was written. Projects, detector files and anything in `library/`
stay out of Git.

## Learning from earlier shoots

This part is optional. Once at least 60 frames from three sessions have been reviewed and the shoot scanned
again, `scripts/judgment.py` can freeze their measurements into a small model:

```powershell
python scripts\judgment.py .local\trip library\preview-model.json
```

The next scans then show a "First look" page, sorted with it. The model is a plain softmax regression on 22 preview
measurements. It is always scored on sessions it has not seen, and the page prints that score next to the ranking,
including how often it misses. No model is included here.

## Tests

They need neither Lightroom nor photos. Build the server first: some tests run the real command line against the real
server and a fake Lightroom. They need Node.js 22.18 or later.

```powershell
node --test
python -m unittest discover -s scripts -p "test_*.py"
```

## Known limits

- The detection thresholds were tuned by eye on one camera and one photographer's pictures.
- The detector knows people, faces and three kinds of board (surfboards, skateboards, snowboards). Other sports are read
  as people only.
- Only one Lightroom client should run at a time.
- Up to 500 chosen frames per edition.
