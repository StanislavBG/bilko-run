---
slug: "cant-make-any-of-the-three-slots-now-you-can-ask"
title: "Can't Make Any of the Three Slots? Now You Can Ask"
excerpt: "Human For Hire's free hour only opened three slots a week. A new button on the booking page now lets you ask for a different time instead of emailing cold."
category: "product"
published: true
published_at: "2026-12-07T17:00:00.000Z"
order: 60
---

Three slots a week is not much room. Human For Hire's free hour with Bilko used to offer exactly three times to pick from, and nothing else. Now there is a button for the rest of the week.

## Three slots a week, same three slots

Human For Hire is a free, 60-minute video call with Bilko. You talk through an AI project: a new idea, an existing repo, or something that is broken. You leave with a short written plan. Nothing starts until you say yes. That part has not changed.

What stayed narrow was the clock. On the booking page, the open times have been fixed at Tuesday, Wednesday, and Thursday, 10 PM Pacific. Maybe none of those three fit your week. Maybe your time zone puts them at 6 AM. Either way, your choices were thin: make one work, or write an email and hope someone got back to you.

![The bilko.run/book page showing three open times: Tue, Wed and Thu at 10 PM Pacific, with an Ask for another time link below](/blog-images/cant-make-any-of-the-three-slots-now-you-can-ask/book-times.jpg "Three open slots a week on the booking page, with the new 'Ask for another time' link just below them")

## A form instead of a cold email

Under the slot grid, there is now a link: "None of these times work? Ask for another time." Click it, and the page swaps the slot picker for a short form, right in place. You type your email, write when works for you in plain words, and add an optional one-line note on what you are working on.

Send it, and you are done. There is no new email to write and no guessing what to include. A hidden field on the form blocks the most common spam pattern, and the server only accepts three requests an hour from the same visitor. That keeps the form open to real people without turning it into a dumping ground.

![The ask-for-another-time form open on bilko.run/book: email field, a text box for when works for you, and an optional topic field](/blog-images/cant-make-any-of-the-three-slots-now-you-can-ask/book-ask-time.jpg "The booking page swaps to this form when you click 'Ask for another time' — no new page, no email needed")

## Where the request actually goes

A request does not just land in an inbox and wait. It is saved straight into the same admin view where Bilko already tracks confirmed bookings. Newest requests show first, right next to the calls that already happened, instead of getting lost in email.

The booking page also now keeps track of its own health. It logs when the slot list loads, when it fails to load, when someone opens this form, and when a send fails. If the flow breaks for someone, that shows up now, instead of a visitor just quietly giving up and leaving.

Three fixed slots a week still is not a lot of room, and that has not changed yet. What changed is what happens when none of them fit. Instead of a dead end, you get a short form that puts your ask in front of Bilko directly. If you are building with AI agents and want a sounding board, pick a time or ask for a better one at [bilko.run/book](https://bilko.run/book). The first hour is still free.
