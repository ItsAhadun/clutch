#!/bin/sh
# Fills vendor/ with the speech-to-text libraries offscreen.js loads. MV3 can't run code from the
# web, so they ship inside the extension; they're fetched from npm rather than kept in git.
set -e
tmp=$(mktemp -d)
npm pack --silent --pack-destination "$tmp" @huggingface/transformers@4.3.0 onnxruntime-web@1.31.0-dev.20260914-8d85527a0
mkdir -p "$tmp/t" "$tmp/o" vendor
tar xzf "$tmp"/huggingface-transformers-*.tgz -C "$tmp/t"
tar xzf "$tmp"/onnxruntime-web-*.tgz -C "$tmp/o"
cp "$tmp/t/package/dist/transformers.min.js" "$tmp/t/package/LICENSE" vendor/
cp "$tmp"/o/package/dist/ort-wasm-simd-threaded.asyncify.mjs "$tmp"/o/package/dist/ort-wasm-simd-threaded.asyncify.wasm vendor/ # the WebGPU build
# TinyASR isn't on npm: a fixed commit, checked against the hash of the file that was tested.
tiny=https://raw.githubusercontent.com/dkaraush/tinyasr/c2e03f26442ab2e4b9e14c3919a85eede2f86d84
curl -fsSL --retry 3 -o vendor/tinyasr.wasm $tiny/web/tinyasr-relaxed.wasm
curl -fsSL --retry 3 -o vendor/TINYASR-LICENSE $tiny/LICENSE
echo "02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d  vendor/tinyasr.wasm" | sha256sum -c -
rm -rf "$tmp"
