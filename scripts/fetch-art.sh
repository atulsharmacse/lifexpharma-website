#!/usr/bin/env bash
# Downloads the OpenArt-generated scene photos and saves them as public/images/art/<name>.webp (1200px).
set -euo pipefail
mkdir -p public/images/art && cd public/images/art
B=https://cdn.openart.ai/openart-ai/production/2026-12/create-image/5CfF4T3OYPtZgjYXSQ0c
while read -r name file; do
  [ -s "$name.webp" ] && continue
  curl -fsSL "$B/$file" -o /tmp/$name.png
  convert /tmp/$name.png -resize 1200x1200\> -quality 80 "$name.webp"
  echo "saved $name"
done <<'LIST'
s1-herbs image_1796750150792_7533c4b1_1796750151202_bbc4e1ee.png
s2-grind image_1796750155540_e3d37e62_1796750156360_7fb94553.png
s3-fill image_1796750154691_28b6ca3f_1796750155163_22ae6b21.png
s4-bottle image_1796750153682_61311be7_1796750154286_6a4c1169.png
s5-range image_1796750155316_e2628e64_1796750155926_5ae582ad.png
c-ayur image_1796750153615_280da84d_1796750155096_0cd06c55.png
c-nutra image_1796750156533_934b8244_1796750158564_2385cb17.png
c-derma image_1796750157532_f659236a_1796750157862_24d340d0.png
c-plant image_1796750162452_e026df7a_1796750162769_54d7bc58.png
LIST
ls -la
