# Radar: real provider logos, action icons, animation and density

Tier 2 (ODD feature spec). Presentation only: no API, schema or persistence changes (`DSN-00.8`).

## Verbatim Request

> Vamos a mejorar un poco la aplicación. Queremos en el apartado de los iconos de los proveedores ocupar el icono real [...]
> en lugar de los placeholders genéricos [...] tanto en los chats y también para el apartado del radar de agentes.
> [...] mejorar cada tipo de acción que hace un agente para que tenga su icono diferenciador [...] comando → terminal,
> ver archivo → archivo, editar → editar, imagen → imagen, proyecto → carpeta.
> Recuerda compilar también al terminar.
> En el apartado de flujo [...] cuando se selecciona, se pinta 2 veces la parte del gráfico y luego se corrige.
> También queremos animar en pulso [...] todo tiene que estar animado. En el flujo también, cuando hay cambios.
> En mapa de código también no se muestra mucha información, son como bloques grandes sin mucha info.
> [...] el texto queda truncado antes [...] se puede mostrar un poco más de texto antes de truncar.
> [...] arriba donde está agentes en vivo [...] eventos por minuto, colocar un poco más de información. Muchas cosas se pueden agrupar más.
> [...] la grilla de tokens ocupados en el rango [...] debería aparecer en métricas arriba de todos los proveedores [...]
> y esa versión también la queremos en el radar en vivo, como una tarjeta al lado de eventos por minuto, y que esa
> tarjeta de eventos por minuto también se anime. [...] que en el radar en vivo, en el fondo, se viera el efecto glow del chat.

The message did not include the icon page link: Lobe Icons (MIT, `frontend/vendor/lobe/LICENSE.txt`) is assumed.

## Scope

- `js/brand-logos.js`: one place that maps providers to logos, for DOM and canvas.
- `js/radar/radar-icons.js`: one place that maps actions, files and nodes to icons.
- All radar views, chat avatars, metrics drawer and KPI strip.

## Acceptance & Verification Commands

- No provider is drawn with two-letter initials where a logo exists.
- Each action type has its own icon plus a text label (never color alone, `DSN-00.5`).
- Updates animate with transform/opacity or canvas tweens; `prefers-reduced-motion` shows the final state.
- Flow view paints once, in its final position.
- `node .agents/hooks/audit-rules.mjs --changed`
- `cargo test --workspace`
- `cargo build --release --workspace`
- Rendered check of every radar view in dark and light themes.

## Delta Log

- 2026-12-25: `.radar-panel-enter` now fades only. Its scale made canvases measure a smaller size and correct it on the
  next poll, which was the double paint of the flow view. Canvases measure `clientWidth/Height`.
- 2026-12-25: DOM views update in place (`js/radar/radar-morph.js`); logos are preloaded, because on a first visit they
  queued behind the first `/api/usage` reading.
- 2026-12-25: `audit-rules.mjs --changed` reports 11 errors that predate this change (constant SVG `innerHTML` in
  `dom.js` and `flow-view.js`, and the `debugger:` stage key read as a statement). Left as they were.
- 2026-12-25: rendered check done in the Cosmic theme for every view; light theme only on the 3D network; Dark Gray not
  checked.
- 2026-12-25: CPU and memory. The views measured whole commands of thousands of characters on every frame (renderer
  over one core and up to 807 MB). Text is now capped and cached, views draw only as often as something moves
  (`FPS` in `radar-anim.js`), graph and mind map reuse a painted scene, the glow is still and the orchestrator is not
  painted behind the radar. Headless Edge afterwards: renderer 7-20 % of a core and about 100-140 MB per view.
- 2026-12-25: logos without boxes, redesigned cards (graph, mind map, flow), mind map laid out sideways, sweep bar of
  Pulse removed, 3D shading centred. Rendered check in Cosmic; light theme on the graph; Dark Gray not checked.
- 2026-12-25: the owner saw the paced ambient frames as stutter. Whatever moves now runs at 60 fps (also unfocused);
  particle speed, breathing glow and live pulses are back; snapshot refresh coalesces in 500 ms.
- 2026-12-25: full screen. `js/fullscreen.js` holds two modes: the whole app (F11, button in both top bars) and the radar
  canvas (F, button on the canvas, Esc leaves), which keeps canvas and side panel and hides the rest, summary strip included; the top bar
  comes back from the upper edge. Desktop uses the narrow IPC command `window_fullscreen`; browsers use the Fullscreen API.
