#!/usr/bin/env bash
# Copies product photos from the current WordPress site into public/images/<slug>.webp.
# Run once while www.lifexpharma.com still serves WordPress. Existing files are kept.
set -euo pipefail
cd "$(dirname "$0")/../public/images"
curl -fsSL "https://www.lifexpharma.com/wp-json/wc/store/v1/products?per_page=100" \
 | jq -r '.[] | select(.images|length>0) | "\(.slug) \(.images[0].src)"' \
 | while read -r slug src; do
     [ -s "$slug.webp" ] && continue
     echo "fetching $slug"
     curl -fsSL "$src" -o "$slug.webp" || echo "failed $slug"
   done
ls | wc -l
