# Shared skin service

Lets Green Launcher players see each other's offline skins and capes on offline-mode servers.
The launcher publishes an offline account's chosen skin and cape here, and the in-game skin agent
fetches the textures of other players that the server sends without any.

- Plain Node.js, no dependencies. Profiles and PNG textures live in the `skins-data` volume.
- A player name is claimed by the first launcher token that publishes it; only that token can change or remove it.
- Uploaded PNGs are size-checked (skins 64×64 or 64×32) and rebuilt from their essential chunks.
- Served under `https://launcher.despical.dev/skins/` through the shared nginx proxy (`plugins-hub-edge` network).

Deploy on the server:

```sh
docker compose up -d --build
```
