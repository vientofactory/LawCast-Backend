# Notice Open Graph assets

The backend Satori/Resvg renderer uses these fixed local assets. Nest copies this directory into `dist/modules/notice/og-assets`; the runtime Docker image already copies `dist`. No renderer asset is fetched from an external URL.

- `Pretendard-Regular.otf`: Pretendard Regular from [orioncactus/pretendard](https://github.com/orioncactus/pretendard), `examples/flutter_pretendard/fonts/Pretendard-Regular.otf`, copied byte-for-byte from the existing frontend asset. SHA256: `3ffbacde6ab8411f1d2db54bb9b1f0b3ee2a738932033722cf0388c06aed1c93`.
- `logo-light.svg`: the existing [LawCast brand asset](https://github.com/vientofactory/LawCast-Frontend/blob/72ffa5658ddedd1a258674b7e5786d801e862559/static/brand/v2/logo-light.svg), unchanged. SHA256: `efc9cb5ca025ce1042224b822e1223bd0e11ba18c20bf1e5f100e8a5f76e8b0d`. The repository [MIT license](../../../../LICENSE) governs project source/assets; third-party font terms remain separate.

## License

Pretendard uses SIL Open Font License 1.1; the original notice and terms are preserved in [LICENSE.txt](LICENSE.txt). This does not replace the repository's license or imply that the font is MIT-licensed.
