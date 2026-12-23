# Engineering notes

What building the bridge taught about Lightroom Classic and Photoshop, and what was decided because of it. The
figures were measured on one Windows 11 machine, on 33-megapixel raw files, with Lightroom Classic 15.6 and 16.0.1
and Photoshop 27.10. Expect other numbers on other hardware; the behaviour is the useful part.

## Lightroom can do more than one thing at a time

The first versions ran one command at a time. The logs showed the cost: over 9,438 commands Lightroom was busy for
4.4 hours while commands waited in the queue for 22.5 hours. So each kind of work was measured on its own.

| Work | What was measured | Decision |
|---|---|---|
| Reading settings | 4–21 ms, even during a render | Up to 8 side by side |
| Rendering previews | One photo 3.5–5.6 s; 6–8 photos in one export session 1.4–1.5 s each; more than 4 sessions at once is slower | Up to 4 side by side, and one session for photos asked together |
| Writing | Lightroom puts catalog write blocks in line by itself | 2 commands admitted, one write at a time |
| The Develop module, the selection | Acts on one active photo only | Strictly one at a time |

Six agents that each edit their own photo (36 calls) went from 39.4 s to 22.2 s; done one after the other, the same
work took 59.1 s. Two commands on the same photo always keep their order. The rules live in
[`Queue.lua`](../plugin/ClaudeBridge.lrplugin/Queue.lua), and a test runs that file in a Lua virtual machine to check
that every command declares the right lane.

## Masks are data

Lightroom keeps masks in the photo's Develop settings, so the bridge can write them directly instead of driving the
Masking panel.

- Positions are fractions of the uncropped photo as the camera recorded it, before rotation. Every position given on a
  preview has to go back through the crop, the angle and the orientation.
- There is no stored "intersect". A ∩ B is kept as A minus the inverse of B, and inverting a mask follows De Morgan's
  laws.
- An AI mask (subject, sky, background) can be written without its bitmap. Lightroom then marks it as out of date, and
  asking it to update computes the mask in 1–6 s. This is also how a subject mask is copied to another photo: the
  request travels, not the pixels.
- Exporting a photo whose AI masks are out of date opens a blocking dialog in Lightroom; the first time, it held the
  bridge for four minutes. The bridge now detects such a photo and refuses to render it until its masks are updated.

## Undo has to be per photo

Lightroom's own undo covers the whole application: it cannot be told which photo, and it cannot say what it is about
to undo. With several agents at work, the last action often belongs to someone else.

The server keeps its own record instead. It reads the settings before and after each write (8 ms on average), keeps
what changed, and can put the earlier values back as a new history step. If the photo no longer holds what that write
left, because somebody moved a slider in between, the undo refuses and names the settings. AI Denoise, Enhance and
the people and reflection removals cannot be undone this way, and the tool says so.

## Finding sensor dust without erasing the scene

A dark round speck may be dust, a distant bird or a mark on a wall. One photo cannot tell. Dust sits on the sensor, so
it comes back at the same place on every frame of the day, while a mark in the scene moves with the camera.

Two frames taken eight minutes apart shared 85 specks within 18 pixels of each other; random noise gave about one such
match per pair. So `remove_dust` heals a speck only when two other frames from the same camera and day show it at the
same place, over at least five minutes (a burst only repeats the scene). Everything else is listed and left alone.

## Transport details

- A Lightroom plugin opens one-way sockets, one client per port, so there are two ports: commands and responses.
- A Photoshop UXP plugin can only open connections, not accept them. There the roles are reversed: the server listens
  and the plugin connects.
- Lua has a single table type, so an empty object comes back from the plugin as an empty list. The server accepts both.
- Lua's number formatting follows the system locale. On a machine that writes decimals with a comma, that breaks JSON;
  the bundled `json.lua` is patched for it.
- The Claude desktop app for Windows redirects what it writes under `AppData` to a private folder. The install scripts
  must therefore run in a normal PowerShell window, or Lightroom never sees the plugin.

## What could not be done

- **Color range masks**: Lightroom stores the sampled color in a form derived from the raw data, which the bridge
  cannot reproduce. A mask made by hand can still be adjusted.
- **Lens Blur**: cannot be switched on from a plugin.
- **Lightroom Classic 16's own Dust Removal**: its result can be read, but there is no way to start it.
- **A narrower network permission in Photoshop**: the manifest forms that name only `127.0.0.1` were refused in the
  tests, so the plugin asks for all domains. It connects to `ws://127.0.0.1` and nothing else
  ([`bridge.js`](../plugin-ps/bridge.js)).
