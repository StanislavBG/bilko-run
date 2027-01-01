---
slug: "session-manager-persona-and-mission"
title: "A Persona and a Mission for Every Claude Code Session"
excerpt: "Session Manager gives each Claude Code session a persona and a mission, with a scheduler that waits out your token limit so your work resumes on its own."
category: "Product Update"
published: true
published_at: "2027-01-01T14:42:34.239Z"
order: 66
---

Claude Code forgets who it is supposed to be the moment you close the terminal. Session Manager keeps each session's job in view. Its scheduler can wait out your token limit, so your work picks back up on its own.

## One persona, one mission, per session

You open Session Manager and give each Claude Code session a persona — who it should act as. You also give it a mission — the job it is doing. That keeps a session on track when you run several at once. Session Manager is a free desktop app that runs on your own computer. Your sessions and files stay there. It is an independent project. Anthropic does not build or support it. It does not include Claude access on its own, so you still sign in with your own Claude Code account. It is built for developers who run Claude Code sessions every day and want one place to see all of them.

![Session Manager's home screen showing a list of active Claude Code sessions](/blog-images/session-manager-persona-and-mission/session-manager-home.jpg "Session Manager's home screen")

## A scheduler that waits for your token limit to reset

Claude Code sessions stop when you hit your token limit. That is the usage cap that pauses you until it resets. Session Manager's scheduler watches for that limit. It waits it out, then resumes your work once you are clear again. You do not have to sit and refresh a terminal to catch the moment it reopens. Every setting for your sessions, personas, and the scheduler lives in one window instead of scattered config files.

Session Manager stays a free, local cockpit for anyone running Claude Code. There is no cloud service and no paid tier. Try it by running `npx claude-code-session-manager@latest` on your own machine. It comes with a free Field Manual too.

https://bilko.run/projects?ref=burrow&utm_source=burrow&utm_medium=blog&utm_campaign=post&utm_content=session-manager
