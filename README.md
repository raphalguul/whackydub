# WhackyDub

WhackyDub is a party game where players record missing audio for video clips.

Only the **host** needs WhackyDub. It runs a server locally. The host can use [WhackyHub](https://github.com/raphalguul/whacky-hub) or any other method to provide remote access to players.

While the game does come with a small sample pack, you will have to provide your own clips. The easiest way to do this is to buy [What The Dub on Steam](https://store.steampowered.com/app/1495860/What_The_Dub/). However, you can also make your own clip packs using [Dub Editor CC](https://github.com/raphalguul/dub-editor-clankercode).

**[❓ RAQ](RAQ.md)** • **[🐛 Report a Bug](../../issues)**

## Install

1. Download `WhackyDub-Setup-<version>.exe` from the Releases page.
2. Run the installer and pick your install folder. Desktop/Start Menu shortcuts are automatically created.
3. If you already have a copy installed and have previously modified the game files, the installer will ask if you want to overwrite those changes.

The installer is not code-signed, so Windows SmartScreen may warn on first run.

## Launch

It is recommended to launch WhackyDub via [WhackyHub](https://github.com/raphalguul/whacky-hub). You will require a Cloudflare account and domain to do so. Alternatively, you can launch the executable directly and forward `localhost:3000` to any domain that your players can access.

If you're launching from source (e.g. if you're not on Windows), you can either use [WhackyHub](https://github.com/raphalguul/whacky-hub) or run:

```
npm run electron:dev
```

To run from source you will need **Node.js 22 or newer with npm** (the release build uses Node 24). The installer target and the automatic binary downloads are **Windows only**. The server itself is cross-platform, so on macOS/Linux you can still launch from code as long as you bring your own ffmpeg (and your own whisper.cpp build if you want transcription).

## First Time Setup

After launching the app, click on Run Setup Wizard

### Directories

- If you have any clips in Steam Workshop, the wizard will try to find them. Alternatively, you can point it to the folder
- If you have What the Dub, the wizard will try to find it. Alternatively, you can point it to the folder
- If you have clip packs in any other folder, you can add more directories (the game comes with a sample pack that's already configured)

### Tools

- The game will try to find [ffmpeg](https://ffmpeg.org/download.html). Alternatively, you can point it to the install folder
- If you want to use local audio transcription you will need additional binaries. Download the CUDA/GPU package if you have an Nvidia GPU. Otherwise download the CPU package (much slower). You will also need at least one model. The large model yields the best results, but smaller models require less space and are faster

## How to Play

- Click on Create Game. This will generate a room code with which players can join through your website/local network
- Check settings (stick with defaults if unsure) and wait for players to join
- Click Start Game once all the players have joined
- In default mode, every player will receive a different video each round with missing audio. They then record something in place of that audio
- Once every player has submitted their recording or once the timer runs out, all the submissions are played on the host screen
- Players then vote which submission they liked best. They can also give one bonus vote (😡, 🤢 or ❤️) to any clip
- At the end of the final round there's an awards ceremony, and a winner is declared

## Updates

The installed app checks GitHub Releases on startup. When a new version is found you can update now, skip that exact version until a newer one appears, or wait until next launch. You can also check manually before starting a game by clicking **Check For Updates** on the host dashboard. Updates require the app to restart; if you choose to wait, a downloaded update installs the next time you quit.

## Known Bugs

- In Same Video Mode, flaky connections can cause the recording phase not to automatically start on the player devices. If that's the case, refreshing the player client after recording phase has started on host usually fixes it.

## Credits

Thanks go to Abyss, Dib, Duke, Kimbo, Lazytown, Lox and many more who have helped me test this software in real-life scenarios. If you want to play WhackySuite games and maybe even want a sneak peek at new versions, join us on the [SJB discord](https://discord.com/channels/@me/1441607512024420556/1530236730920407070).

Emoji artwork is from Twemoji by Twitter, Inc. and other contributors, licensed under CC-BY 4.0. Files in public/emoji/ (and the generated 128px variants in cache/emojis-small/ where applicable) are © Twitter, Inc. and other contributors.

The sample Pack contains the following music:

"Take a Chance" Kevin MacLeod (incompetech.com)
Licensed under Creative Commons: By Attribution 4.0 License
https://creativecommons.org/licenses/by/4.0/

"Darkness is Coming" Kevin MacLeod (incompetech.com)
Licensed under Creative Commons: By Attribution 4.0 License
https://creativecommons.org/licenses/by/4.0/

## AI Disclaimer

This project is largely based on clanker code. I am not an experienced programmer, just a guy who wanted this kind of software and got AI to make it. There are also music placeholders that are clanker-generated. These are just for demonstration purposes, I suggest you replace them with real music. Apart from the code and the audio, there may also be some AI visuals included. These are intended as placeholders until I get around to draw something for real. If you object to the use of clanker assistance I suggest you do not download this software.

The use of AI is also the main reason why the Whacky project is free for anyone to use as long as that use is not being monetized (see below).

## License

WhackyDub is free to use, modify, and share for non-commercial purposes.
Commercial use is not permitted: you may not sell it, include it in a paid
product or service, or publish it (or a modified version) on a paid
storefront such as Steam. See [`LICENSE`](LICENSE) for the full terms.
