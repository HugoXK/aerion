# Rebuild the Hangar artwork

Status: snapshot dated 2026-12-22. Precedence: [plan/README.md](plan/README.md#0-precedence).

Keep the original Aerion Airline Vector Collection v4 and Global Asset Archive
outside the worktree. Use the unpacked source roots, including
[PlaneIMGS](https://github.com/abriginets/planeimgs/tree/9ed7534f164a087dbb44f7bb53c7d1a92fc3d2aa)
and [Airlines Logos Dataset](https://github.com/imgmongelli/airlines-logos-dataset/tree/7b001fb8d5d0a2f875d57b2b5a8a8056b2fbc63a).
The two additional roots are required. The build checks each reviewed input
against scripts/lib/reviewed-art.json before replacing the output directory.
Use a clean disposable worktree for the build. The output directory is cleared.

```sh
node scripts/build-assets.mjs --v4="$VECTORS" --archive="$ARCHIVE" \
  --planes="$PLANEIMGS" --logos="$LOGOS" --date=2026-12-22
npm run data:attribution
npm run data:check
npm test
npm run build
node scripts/next-smoke.mjs
```

Compare new marks against all existing variants. Check the operator name,
IATA, ICAO and registry identity. Inspect the actual mark and reject reused
placeholders and code collisions. Keep vector masters. For comparable PNGs
compare visible pixels after transparent padding is excluded. Only substantial
empty margins (over 12% on either axis) are trimmed. No rescaling or recolouring.

For each aircraft check the exact variant, titles, direction, edges and
transparent silhouette on both light and dark backgrounds. Review the matching
mask in src/next/airframe.mjs and exercise the three illustrative finishes.
An operator study is not evidence of an actual livery or an operated route.
The gallery includes historical profiles while coverage counts only included
registry records. Keep the missing-image journey pointed at an uncovered type.
Restore the complete previous build and masks together if verification fails.
