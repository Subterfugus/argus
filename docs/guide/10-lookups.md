---
title: Looking things up
group: Every day
summary: Web answers with sources, weather, places, stocks, and things Argus keeps watch on for you.
---

## The web

Ask anything that needs today's facts and Argus searches for it, reads what it finds, and says where the answer came from. When sources disagree, or there's only a forum post to go on, it says so.

- “Who won the game last night?”
- “What's the latest on the bridge closure?”
- “Read this page and tell me what it says about refunds.” (with a link)

### Which search it uses

- A request that **Claude** answers uses Claude's own web search.
- A **typed** request answered by another model asks Claude's search too. That takes about ten seconds.
- **Spoken** requests, the briefing and live fact-check need an answer faster than that, so they use Brave Search if you've given Argus a key, and DuckDuckGo otherwise.

A Brave key is optional and makes the fast searches more reliable. It goes in [Settings → System](settings:system/Brave%20Search%20API%20key).

For a question that deserves more than one search, hand it off as [research](guide:research).

## Weather

- “What's the weather?” “Will it rain on Saturday?” “The forecast for next week.”
- Forecasts go sixteen days ahead.
- “Here” means home when you ask at the PC. From the phone, it means where the phone is when that's far from home.
- In the United States, official weather alerts are included, and a severe one near home is announced on its own. They show on the weather card on the PC and the phone, the severe ones in red.

## Places

- “Is there a pharmacy open near me?”
- “When does the hardware shop close?”
- “Coffee near the station.”
- “Directions from my house to the stadium.” Give a street address if you like. When the map doesn't know the house number, the route starts from your street, Argus says so, and the Google Maps link still uses the full address.

Argus works out opening hours for you (“open, closes at 9”) when the place publishes them.

## Stocks

- “Analyze Nvidia.”
- “Compare AMD and Nvidia.”
- “How's the S&P doing this year?”

You get a chart and the figures: price against the market, revenue and profit by year, how the valuation compares with its own past and with similar companies, and the case for and against. Argus doesn't say buy or sell unless you ask, and then it's marked as an opinion.

## Keeping watch

A watcher checks something for you and speaks up when it changes.

- **A price.** “Tell me when this drops below 50 dollars.” (with the product's link)
- **Back in stock.** “Tell me when it's available again.”
- **News.** “Watch for news about the new stadium.”
- **A stock or coin.** “Tell me if Bitcoin goes above 100,000.”
- **A package.** “Track this.” (with the tracking number). Shipping emails and phone notifications start this by themselves.
- **A flight.** “Watch flight BA 117 today.”

“What are you watching?” lists them. They're also on **Activity → More → Watchers**, where each can be paused or removed.

## What did I miss

“What did I miss?” reads the texts and chat messages that arrived on your phone and gives you the gist, thread by thread, including what needs a reply. The phone app needs notification access and the apps picked; see [On your phone](guide:phone).

## Your own files

“Find the lease in my documents.” See [Your files and studying](guide:files).
