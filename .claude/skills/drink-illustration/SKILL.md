---
name: drink-illustration
description: Draws a stand-in picture of a cocktail (glass, liquid, ice and garnish on a dark bar background) as a 4:3 JPEG and uploads it to the local Home Bar app. Use when a Cocktail needs a placeholder, generated, fake or test picture, when seeding Cocktails that have no photo, or when asked to redraw or replace one of these illustrations. Not for real photos or for editing a photo.
---

# Drink illustration

Pictures are drawn as SVG in code and saved as 1600x1200 JPEGs. No image model or network access is needed. They are illustrations, so never present one as a photo of the real drink.

Run every command from the repo root. Put specs and pictures in your scratch folder, not in the repo.

## 1. Describe the drink

Read the recipe first so the glass, color and garnish match it. Then write a JSON file of one or more drinks, keyed by exact Cocktail name:

```json
{
  "Paloma": {
    "glass": "highball",
    "liquid": ["#f9b7a0", "#ee7f6d"],
    "background": ["#4a2030", "#160a10"],
    "ice": "cubes",
    "bubbles": true,
    "rim": "salt",
    "garnishes": ["grapefruit-wheel"]
  }
}
```

| Field | Values |
|---|---|
| `glass` (required) | `rocks`, `highball`, `coupe`, `martini`, `shot` |
| `liquid` (required) | Two hex colors: top, bottom. Make the bottom a little darker. |
| `background` (required) | Two hex colors: center, edge. Keep both dark so the glass stands out. |
| `ice` | `none` (default), `cubes`, `large`. Only `rocks` and `highball` take ice. |
| `garnishes` | `lime-wheel`, `lemon-wheel`, `orange-wheel`, `grapefruit-wheel`, `orange-peel`, `lemon-peel`, `lime-peel`, `cherry`, `olives`, `mint`, `pineapple-wedge`, `black-olives`, `celery`, `cucumber`, `strawberry`. Use one or two. |
| `rim` | `salt`, `sugar` |
| `foam`, `bubbles` | `true` for egg white drinks, `true` for soda or sparkling wine |

`presets.json` holds the ten starter drinks. Copy the closest one and change it.

Color guide: citrus sours are pale yellow-green, whiskey drinks amber, Campari drinks red, sweet vermouth drinks red-brown, and gin or vodka drinks nearly clear. Choose a background that contrasts with the liquid, and vary it between drinks so the menu doesn't look uniform.

## 2. Draw it

```bash
node .claude/skills/drink-illustration/draw.mjs <specs.json> <output-folder>
```

It writes one JPEG per drink plus `sheet.png`, a contact sheet of them all.

## 3. Look at it

Open `sheet.png` with your file reader before uploading. Check that:

- the drink is recognizable and matches its recipe
- the glass stands out from the background
- the garnishes don't hide each other

Adjust the spec and redraw until it looks right.

## 4. Upload it

With the dev server running on `http://localhost:3000`:

```bash
node .claude/skills/drink-illustration/upload.mjs "Paloma" <output-folder>/paloma.jpg
```

- It reads the write token from the Keychain (see "Local API Access" in `CLAUDE.md`) and only talks to localhost.
- It stops if the Cocktail already has a photo. Pass `--replace` to swap an old illustration for a new one. This never deletes real photos, and it refuses if the Cocktail has one.
- The alt text ends in `(illustration)`. That marks the picture as a stand-in, so keep it.
- Uploads are limited to 10 per minute. The script waits and retries.

## Swapping in real photos later

Upload the real photo at `/admin/cocktails`, make it the main photo, then delete the illustration. To find Cocktails still using a stand-in, look for a `heroPhoto.altText` that contains "illustration" in `GET /api/v1/cocktails?makeableOnly=false&limit=100`.

## Adding a glass or garnish

Both live in `draw.mjs`. A glass needs an outline, an inner shape that clips the liquid, and the rim and liquid positions. A garnish is a function that returns SVG for a given glass. Add the new name to the table above, then draw it in every glass it suits and look at the result.
