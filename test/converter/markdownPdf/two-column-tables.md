---
title: Weather tables in two columns
documentclass: revtex4-2
classoption: [reprint, aps, prb]
bibliography: refs.bib
---

<!-- A stand-in written for this project's Markdown-to-PDF tests (CC0 1.0). -->

# Weather

The week of [@tbl:week] was mild, and [@tbl:sites] says where each reading was taken. The rain gauge was read
each morning at eight, and the wind was taken as the mean over the ten minutes before the hour.

Table: A week of weather on the hill {#tbl:week}

| Day | High | Low | Rain | Wind | Gust | Sun | Cloud | Damp | Frost |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|:--|
| Monday[^calm] | 12.5 | 4.1 | 0.0 | 13 | 22 | 5.5 | 40 | 81 | none |
| Tuesday | 14.0 | 6.3 | 2.5 | 9 | 17 | 3.0 | 75 | 88 | none |
| Wednesday | 9.5 | $-1.5$ | 11.0 | 21 | 38 | 0.5 | 100 | 95 | light |

[^calm]: The calmest morning of the week.

The same readings in metric and old units, without a caption:

| Day | High (C) | High (F) | Low (C) | Low (F) | Rain (mm) | Wind (km/h) |
|:--|--:|--:|--:|--:|--:|--:|
| Monday | 12.5 | 54.5 | 4.1 | 39.4 | 0.0 | 13 |
| Tuesday | 14.0 | 57.2 | 6.3 | 43.3 | 2.5 | 9 |

Table: Where the readings were taken {#tbl:sites}

| Site | Height | Since | Gauge | What is there | Notes |
|:--|--:|--:|:--|:--|:--|
| Hill | 220 m | 1998 | tipping | A rain gauge, a wind vane and a small screen for the thermometers on a post | The readings of [@tbl:week] come from here; the site is open to the west [@callaway1959] |
| Field | 40 m | 2004 | funnel | A second gauge by the hedge, out of the wind | Read on Mondays only, with $x = 2.5$ mm as the smallest step |

Table: Words used in these notes {#tbl:words}

| Word | Meaning |
|:--|:--|
| Screen | A white box with slatted sides that keeps the sun off the thermometers but lets the air through |
| Gust | The strongest wind over a few seconds, which can be twice the mean wind on a rough day in spring |

Table: Tools {#tbl:tools}

| Tool | Use |
|:--|:--|
| Gauge | Rain |
| Vane | Wind |

| Month | Days of rain |
|:--|--:|
| March | 14 |
| April | 11 |

# Notes

Rain fell on most days of the spring [@callaway1959]. The hill site stayed damp for longer than the field, which
drains fast after rain and warms early in the morning sun.
