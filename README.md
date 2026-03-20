# video-translator

CLI to translate and dub a video into a target language.

## Setup

1. Install dependencies and verify system tools:

```bash
./script/setup
```

2. Create a local env file:

```bash
cp .env.example .env
```

3. Fill in `.env`:

- `GEMINI_API_KEY`: Gemini API key for translation
- `GOOGLE_CLOUD_PROJECT`: Google Cloud project id
- `GOOGLE_APPLICATION_CREDENTIALS`: absolute path to a Google Cloud service account JSON file for Speech-to-Text and Text-to-Speech
- `GOOGLE_CLOUD_LOCATION`: Speech-to-Text region, for example `us` or `eu` when using `chirp_3`

## Usage

```bash
./script/dub dub input.mp4 --to pl-PL
```

Optional flags:

- `--from <bcp47|auto>`
- `--out <path>` to copy the final video somewhere else as well
- `--keep-temp`
- `--manifest <path>` to copy the manifest somewhere else as well
- `--original-volume <0-1>`
- `--dry-run`

Each job keeps a recoverable workspace next to the input video in a directory named after the file stem. For `input.mp4`, artifacts go into `input/`, with the final video written to `input/result.mp4` and the manifest to `input/manifest.json`.

The manifest also includes an estimated USD cost summary for the current run, based on model token usage plus the current list prices for Speech-to-Text, Gemini translation, and Chirp 3 HD Text-to-Speech.
