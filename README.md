# Lifexpert Pharmaceuticals website

Static site served by Cloudflare Workers (static assets). Everything the site serves is in `public/`.

- `public/index.html`: the whole site (motion edition, GSAP self-hosted in `public/js`).
- `public/images/<product-slug>.webp`: product photos; the page shows drawn packs where a photo is missing.
- `scripts/fetch-images.sh`: copies photos from the old WordPress site (run before the domain moves).

Deploy: `npx wrangler deploy` from this folder, or connect the repository in Cloudflare (Workers & Pages, Import a repository) with deploy command `npx wrangler deploy`.
