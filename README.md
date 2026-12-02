# Wasabi Bot

A Discord bot that replies when you mention or DM it, runs slash commands, and plays internet radio in voice channels. It runs on Cloudflare Workers and uses OpenAI for its replies.

## Quick start

You need:

- Node 24
- Docker running (Docker Desktop or Colima)
- An OpenAI API key
- A Discord application for Dev, with the Server Members and Message Content intents turned on and its bot invited to a test Guild

```sh
npm install
cp .dev.vars.example .dev.vars   # fill in the Dev application's bot token, your OpenAI key, any string for GATEWAY_CONTROL_TOKEN
npm run dev
```

`npm run dev` connects the bot to Discord and syncs its slash commands. The first run takes about a minute to build the radio image.
