# Whacky Dub — FAQ

## I have downloaded the game, what else do I need?

- You need a way for players to connect to your game. I recommend [WhackyHub](https://github.com/raphalguul/whacky-hub). You will require a Cloudflare account and domain. Any other way to expose `localhost:3000` to your players will work as well.
- You need to download a few more binaries. Run the Setup Wizard. ffmpeg is pretty much mandatory, the whisper binaries and model are required if you want the dubs to be transcribed (recommended).
- You will need more clips. The easiest way to do this is to buy [What The Dub on Steam](https://store.steampowered.com/app/1495860/What_The_Dub/). This will immediately give you access to hundreds of clips. The WTD workshop contains even more. You can configure clip directories in the Setup Wizard.
- You need friends. If you don't have them, you can try your luck at the [SJB discord](https://discord.com/channels/@me/1441607512024420556/1530236730920407070).

## Do I need to own What the Dub to host this game?

No. But it helps.

## Do I need to have my own website to host this game?

No. But it helps.

## I have downloaded some files and the Setup Wizard froze

Not really a question, but: CPU/CUDA binaries for whisper transcription have to be extracted after download. During this time the wizard will become unresponsive. Since the CUDA files are quite large, this may take a while.

## How many people can play?

There are 10 player slots. Note that rounds become longer with a higher player count. You might want to reduce the number of rounds if the number of player rises.

## Can the host play?

Yes, but not through the host interface. The host can simply connect the same way other players are connecting. If the host wants to ensure that they have a spot, they can connect before revealing the room code to the rest of the players.

## WHat is the difference between "Connect" and "Connect as Audience"?

"Connect" is the primary way for players to connect to your game. Connecting as audience means you don't get to dub, but you do get to vote on the submissions and play a minigame as well. This is intended for players who can't stay at the screen the entire time or if the maximum number of seats is already filled.

Note that audience mode has not been tested as thoroughly as regular player connections.

## Why do I keep disconnecting from the game?

If I knew, it probably wouldn't be happening. If you disconnect, try refreshing the page. Your client ID is saved locally, so when you try to reconnect, the server should recognize you. Not guaranteed, but worth an attempt.

We've had some mixed results when connecting via mobile. So if you're experiencing connection issues while using a phone, the short-term fix might be to switch to a desktop device. Second best thing is to never swap away from the game's browser tab while playing. The long-term fix would be to [report the bug](../../issues). I will need at least the following information: Which operating system (PC/Android/iOS etc.), which browser (Chrome/Firefox/Safari etc.), what exactly you were doing when the disconnect happened.

## I am on Linux, MacOS, Android, Windows XP etc. - who can help me with my problem?

Probably not me. The WhackySuite is developed and tested under Windows 10. I lack the expertise and the testing equipment to solve platform-specific problems. You can [open an issue](../../issues), but I'd be very pessimistic.