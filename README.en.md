<div align="center">

<img src="public/logo.png" alt="PurinBox" width="280" />

# PurinBox

An AI image dataset preparation toolbox that makes training data workflows effortless

[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
![Version](https://img.shields.io/github/v/tag/YPuddin-Neko/PurinBox?label=Version)
![Rust](https://img.shields.io/badge/Rust-Tauri%202-orange)
![React](https://img.shields.io/badge/React-19-61DAFB)

[Download](https://github.com/YPuddin-Neko/PurinBox/releases/latest) · [Features](#features) · [Quick Start](#quick-start) · [Changelog](CHANGELOG.md) · [简体中文](README.md)

</div>

---

PurinBox is a cross-platform desktop application built with **Tauri 2 + React** for anime and general AI image training dataset preparation. It brings together image preprocessing, automated tagging, visual tag management, bucket analysis, upscaling, clustering, deduplication, and metadata editing in one workspace.

> [!NOTE]
> This project is built through **Vibe Coding** — from architecture design to every line of code.

## Features

### Dataset Preprocessing

Most preprocessing tools accept either a single image or a whole directory, with optional recursive subfolder scanning.

| Tool | Description |
| --- | --- |
| **Aesthetic Scoring** | Automatically scores image aesthetic quality and sorts files into 7 tiers |
| **Image Crop** | Batch cropping with center, cover, aspect-ratio, and edge modes |
| **Rule-of-Thirds Crop** | Subject-aware composition cropping powered by person detection |
| **Image Scale** | Proportional resizing by target pixel area, aligned to common training resolutions |
| **Image Flip** | Batch horizontal, vertical, or dual-axis flipping |
| **Resolution Filter** | Filter images by width, height, or resolution thresholds to copy or delete |
| **Resolution Analysis** | Analyze resolution distribution, detect rare dimensions, and recommend aspect-ratio aggregation |
| **File Keeper** | Batch keep or delete files by extension rules |
| **Format Convert** | Batch convert to PNG, JPG, JPEG, WebP, BMP, or AVIF (also reads TIFF, GIF, PSD, and AVIF) |
| **Alpha Channel Convert** | Flatten transparent images onto a solid background color |
| **Batch Rename** | Sequential renaming with custom prefixes, optional shuffling, and synced tag sidecar renaming |
| **Perspective Transform** | Random batch perspective transforms for data augmentation |
| **Blur / Noise** | Batch Gaussian blur and noise augmentation |

### Dataset Processing

| Tool | Description |
| --- | --- |
| **Image Tagger** | Generate tags with local WD, CL or PixAI models or describe images with a VLM. Hybrid Tagging refines local tags with a VLM and supports GBC and MOSS annotations. |
| **Tag Manager** | Visually manage Danbooru (`TXT`), natural-language (`TXT`), combined (`JSON`), and GBC (`GBC.JSON`) caption files with multi-tag filtering, batch add/remove/replace, drag-and-drop reordering, tag translation, and zoomable preview |

### Advanced Tools

| Tool | Description |
| --- | --- |
| **Tag Optimize** | Semantically sort tags or refine existing captions against the image using LLMs |
| **Bucket Preview** | Preview training resolution buckets compatible with SD-Scripts and Diffusion Pipe, with parameter suggestions and export |
| **Image Upscale** | Batch super-resolution upscaling powered by Real-ESRGAN |
| **Image Cluster** | Automatically group images by visual features to organize styles, characters, or scenes |
| **Image Dedup** | Perceptual-hash duplicate and near-duplicate detection and cleanup |
| **Dataset Balancer** | Step and epoch balancing calculator with distribution charts for LoRA / DreamBooth multi-concept folders |
| **Image Metadata** | Read, edit, and export generation metadata from A1111, ComfyUI, and NovelAI images (PNG / WebP / JPEG) |

### MOSS annotations

In **Hybrid Tagging**, choose **TXT** for comma-separated tags or a caption. Choose **JSON** for full or simplified tags or either MOSS format.

- **MOSS Caption** saves long, medium and short descriptions, watermark boxes and border information.
- **MOSS Layout** saves a summary and the coordinates, type and description of each region. Enable GBC to locate regions using detection boxes.

VLM tagging and GBC refinement can also produce both formats. Select an image in **Tag Manager → Structured Tags (JSON)** to edit descriptions and adjust boxes on the preview.

PurinBox normally writes a matching `.json` file. If the image already has regular JSON tags, it saves the MOSS annotations in `.moss.json`. When both files exist, select the `.moss.json` suffix in your training tool to use the MOSS annotations.

### GBC Structured Captioning

PurinBox integrates KohakuGBC to generate accurate natural-language captions grounded in regions and object relationships:

- Use **Image Tagger → GBC Refine** to enrich existing `TXT` or `JSON` captions, or enable GBC in a **Hybrid Tagging** caption preset.
- **Managed Environment & Models**: Automatically sets up an isolated `env/gbc` environment and downloads selected detection and embedding models (such as OWLv2 and SAM 3) into `models/gbc`, supporting CPU, CUDA, and MPS (with an optional experimental GPU acceleration toggle in Settings).
- **Graph Editing**: Keep `.gbc.json` sidecars to inspect hierarchical bounding boxes, adjust region boxes and node descriptions in **Tag Manager → GBC Format**, and re-run refinement afterward.

### General Capabilities

- Light / Dark themes and automatic system-locale selection (English, Simplified Chinese, Japanese)
- Live hardware monitor (CPU, RAM, GPU) and global task queue
- Built-in tag translation (Google, Baidu, Youdao, Bing) with local SQLite cache
- HTTP / SOCKS5 proxy support and Hugging Face token management

## Quick Start

### Download

Grab the latest release package for your platform from [Releases](https://github.com/YPuddin-Neko/PurinBox/releases/latest):

| Platform | Package |
| --- | --- |
| Windows | `PurinBox_x.x.x_x64-setup.exe` / Portable ZIP |
| macOS (Apple Silicon) | `PurinBox_x.x.x_aarch64.dmg` |
| macOS (Intel) | `PurinBox_x.x.x_x64.dmg` |
| Linux (x64 / ARM64) | `.deb` / `.rpm` / `.AppImage` |

### System Requirements

- **Windows** 10 / 11, **macOS** 12+, or a modern **Linux** distribution
- **GPU Acceleration (Optional)**: CUDA 12.x + cuDNN 9.x on Windows / Linux; CoreML / MPS on macOS

### Build from Source

#### Prerequisites

- [Node.js](https://nodejs.org/) 20.19+ or 22.12+
- [Rust](https://www.rust-lang.org/tools/install) >= 1.97
- [Tauri 2 Prerequisites](https://v2.tauri.app/start/prerequisites/)

On Ubuntu / Debian, install the required system libraries:

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential curl file libayatana-appindicator3-dev libgtk-3-dev \
  libssl-dev libwebkit2gtk-4.1-dev libxdo-dev librsvg2-dev \
  libfuse2 patchelf rpm wget
```

#### Develop & Bundle

```bash
git clone https://github.com/YPuddin-Neko/PurinBox.git
cd PurinBox

npm install
npm run tauri dev    # Development mode
npm run tauri build  # Production build
```

## Tech Stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19 + TypeScript + Vite 7 |
| Desktop Framework | Tauri 2 (Rust) |
| Image Processing | image-rs, psd, pure-Rust AVIF (zenavif-parse + rav1d) |
| Local Inference | ONNX Runtime / PyTorch / Real-ESRGAN (Python) |
| Storage | SQLite (rusqlite) |

## License

Licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). Noncommercial use is permitted under the license terms; commercial use requires separate permission. Third-party dependencies and models follow their respective licenses.

## Contributing

Issues and Pull Requests are welcome.
