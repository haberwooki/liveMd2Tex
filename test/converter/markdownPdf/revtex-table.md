---
title: Wide tables in a REVTeX document
documentclass: revtex4-2
classoption: [reprint, aps, prb]
bibliography: refs.bib
---

<!-- A stand-in written for this project's Markdown-to-PDF tests (CC0 1.0). -->

# Tables

The garden tools of [@tbl:tools] cover most small jobs, and [@tbl:beds] lists the beds.

Table: Garden tools and what each is for {#tbl:tools}

| Tool | What it is for |
|:--|:--|
| A long-handled spade with a treaded blade for turning over heavy clay soil in early spring | Digging new beds, lifting turf and moving soil from one side of the plot to the other in a few loads |
| A small **hand trowel** with a narrow pointed blade | Planting bulbs [@callaway1959] at a depth of about $3 \times d$, where $d$ is the bulb's width |
| a | b |

Table: Beds, their sizes and notes {#tbl:beds}

| Area | Note | Outcome |
|--:|:--|:--|
| 12.5 | The north bed of [@tbl:tools] gets shade after noon and stays damp for $n = 10^2$ hours after rain | Ferns and hostas did well, with **no** sign of slugs over the whole summer season |
| 8 | The south bed is raised and drains fast, so it needs water every other day in July and August | Tomatoes ripened early; the lettuce bolted in the heat of the first week of July |

A table without a caption:

| Item | Long description |
|:--|:--|
| x | This text is long enough to wrap in a column of a two-column page, which is the point of the test here |
| y | Short |

# Text

Soil warms slowly in spring [@callaway1959].
