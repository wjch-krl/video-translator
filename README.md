# video-translator

CLI to translate and dub a video into a target language. Completely vibe-coded, feel free to use and modify.
In spare time, I plan to use different voices for different characters.

## Dependencies

- Node.js 22+
- npm
- `ffmpeg` and `ffprobe` available in `PATH`

Quick install examples for FFmpeg:

```bash
# macOS
brew install ffmpeg

# Ubuntu / Debian
sudo apt install ffmpeg
```

## Setup

1. Install npm dependencies and verify system tools:

```bash
./script/setup
```

1. Create a local env file:

```bash
cp .env.example .env
```

1. Obtain credentials:

- `GEMINI_API_KEY`: create an API key in Google AI Studio or from a Google Cloud project with the Gemini API enabled. Use a dedicated key for this tool and keep it only in `.env`.
- `GOOGLE_CLOUD_PROJECT`: your Google Cloud project id.
- `GOOGLE_APPLICATION_CREDENTIALS`: create a dedicated Google Cloud service account for this project, grant only the permissions needed for Speech-to-Text and Text-to-Speech, download the JSON key once, and store it outside this repository. Point the env var to the absolute path of that file.
- `GOOGLE_CLOUD_LOCATION`: Speech-to-Text region, for example `us` or `eu` when using `chirp_3`.

Basic credential hygiene:

- Do not commit `.env` or service-account JSON files.
- Prefer storing the service-account JSON somewhere like `~/.config/video-translator/` instead of the repo root.
- Rotate the key immediately if it is ever committed or shared.

1. Fill in `.env`.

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
