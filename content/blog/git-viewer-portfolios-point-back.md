---
slug: "git-viewer-portfolios-point-back"
title: "Every Git Viewer Portfolio Now Points to Yours"
excerpt: "Git Viewer's shared portfolios now link back so visitors can build their own, and the $5/yr offer shows up before they even sign in."
category: "Product Update"
published: true
published_at: "2026-12-28T17:00:00.000Z"
order: 65
---

Git Viewer turns a public GitHub profile into a hosted portfolio and a printable resume. Type a username at https://bilko.run/projects/git-viewer/?ref=burrow&utm_source=burrow&utm_medium=blog&utm_campaign=post&utm_content=git-viewer and it builds the page from your real public repos. This month I shipped two changes to what happens after someone lands on that page.

![A git-viewer portfolio page](/blog-images/git-viewer-portfolios-point-back/git-viewer-home.jpg "A git-viewer portfolio page, built from one GitHub username")

## A portfolio page now points back to git-viewer

Every portfolio git-viewer builds now carries a "Make your own portfolio" link. Before, a visitor had no way back to the site. If someone found your portfolio in a job application, they had to search for git-viewer on their own. Now the link sits right on the page. I tagged it so I can see which portfolios send people back to try it.

This helps anyone who shares a git-viewer portfolio, like a developer applying for a job, or a recruiter passing the link to a hiring manager. Either way, the next visitor can start their own portfolio in one click. To try it, go to https://bilko.run/projects/git-viewer/?ref=burrow&utm_source=burrow&utm_medium=blog&utm_campaign=post&utm_content=git-viewer and type your GitHub username. The free plan builds one portfolio, your most active public repo, and rebuilds it once a day when someone views it.

## The $5/yr plan now meets signed-out visitors

Git Viewer's $5/yr plan lets you pick up to 12 of your public repos. It refreshes them every day instead of once. Before this change, the app counted the offer as "seen" as soon as it loaded on the page. That overcounted how many people really looked at it. Now the event only fires when the offer card is at least half visible on screen, so the numbers show real attention instead of a page load.

The card also shows the offer to signed-out visitors. If you sign in right after seeing it, your account upgrades on its own. You do not have to find the offer again. You can see the free and paid plans side by side the moment a portfolio loads.

Git Viewer used to end a portfolio visit at the page itself. Now every portfolio links back to making your own, and the $5/yr offer meets signed-out visitors instead of waiting for them to log in first. Next, I want to see if that new link turns portfolio viewers into new portfolios. Try it yourself at https://bilko.run/projects/git-viewer/?ref=burrow&utm_source=burrow&utm_medium=blog&utm_campaign=post&utm_content=git-viewer.
