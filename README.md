# PNG Squeeze

A dependency-free Node.js PNG optimizer for the Make.fun screenshot bounty. It reads every `/input/<id>/image.png` and writes a lossless, checker-compatible result to `/output/<id>/image.png`.

The encoder preserves all four pixel channels, including the RGB values of fully transparent pixels. It selects grayscale, grayscale with alpha, RGB, RGBA, or an indexed palette when the image permits it, then compares PNG row filters and deterministic zlib settings. It uses only Node.js built-in modules.

## Run

The grader runs the entry with Node 22:

```sh
node /bot/main.ts
```

For local practice, unpack the official kit and run its `grade-local` command against this repository. No install step or environment secrets are required.

## Verification

On the official practice set, the entry answered all 8 images and scored **698,117** with the kit's local process driver. The bundled fixed-Paeth baseline scored **420,399** under the same driver. The grader ran the entry twice and confirmed identical output bytes. These are practice results; the scored final set is drawn after entries close.

## License

MIT. See [LICENSE](LICENSE).
