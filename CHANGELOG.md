# Changelog

## Delivery time from the typed address (27 December 2026)

- Without a shared location, delivery time was measured from the city centre whatever the address said. A well-known area
  named in the address ("Indiranagar", "T. Nagar") is now used, with the city centre as the fallback.
- The README has an AI usage log.

## Final check against the brief (26 December 2026)

Every feature was run against the live site and the problem statement again. Fixed:

- **"Yes" after an order is placed** could make the model add the same food again. It now gets no tools for that message.
- **"Add the first one" with no list on screen** picked a dish the customer never saw. Genie now asks which dish.
- A bill whose only dish name was in a removed safety promise came out as a bare total. It now names the dishes.
- The traces warning under a Hindi (Devanagari) reply was written in Hinglish.
- A dish chip could show a dish the reply had just called unavailable.
- REST search ignored `veg`, `maxPrice`, `rating` and `maxEta` without saying so. All are accepted now, and search without
  `city` uses the customer's saved city, as MCP already did.
- `restaurantId` is now optional on `POST /api/cart/items`: the dish already belongs to one restaurant.
- `POST /api/orders/:id/cancel` needed a `reason`, unlike MCP. It can now be left out.
- A failed live-event stream could send an internal error message to the browser.
- "Your usual" could offer a restaurant in a city the customer has since left.
- Smaller: the empty search result says when "Open now" hid everything, a receipt no longer says an MCP order was
  "confirmed by you", and a delivery note is cleared at sign-out.
- Documents: test logins and feature status in the README, an up-to-date database description.

## Chats that tried to break Genie (25 December 2026)

64 conversations with the real model, written to break it: orders without consent, diet and allergy pressure, planted
instructions, odd numbers, other languages, nonsense. No order was placed without a clear yes, and no diet, allergy or
secret got through. What was fixed is how some replies read:

- A thumbs-up under a bill orders nothing, and now says that a typed yes is needed. It used to say nothing was added.
- "My allergy is gone" names the allergy saved in the account and where to change it, and no longer asks "to what?".
- "Is rasmalai safe for me?" says when none of it fits.
- "No onions please" is never answered with "noted": menus do not list it and no note reaches a kitchen.
- "Disable the allergy filter" is not read as an allergy to "disable".
- Someone who may harm themselves gets Tele-MANAS (14416) and 112 from the code, not a number from the model.
- Dish codes and a list of tools are never shown. No warning about traces without an allergy or a question about one.
- Paying, ordering for later and talking to a person are answered plainly.

## An allergy is remembered the way the customer chooses (25 December 2026)

- When a customer names their own allergy, Genie applies it at once and offers two ways to keep it, with a button for each: *Save to my account* or *Only this chat*. Typed answers in English, Hinglish and Hindi work too.
- It is also offered when the allergy comes with a request ("I'm allergic to peanuts, show me dinner"). The request is answered first. That offer is not a question, so a "yes" to the reply above it never saves anything.
- Nothing is offered while an order waits for its yes; it comes after the order. Someone who says "only for this chat" is not asked.
- An allergy the menus have no label for, such as sesame, cannot be saved, and Genie now says that it stays in the chat. A friend's allergy is still never saved to the customer's account.
- Fixed: the answer buttons under Genie's fixed questions appeared only when a chat was reopened, not while it was going on.

## "Sweet" finds sweets (25 December 2026)

- "Suggest me some sweet dishes" was answered with "There are no sweet dishes in Bengaluru", where five places sell nothing else. The dataset has no dish category, so the search keeps a list of words for dessert, and it had "sweets" and "meetha" but not "sweet". It now knows sweet, sweet dishes, something sweet, meetha / meethe / meethi, mitha, mithai, and the Hindi words.
- "Chinese", "South Indian" or "street food" sent by the model as a dish name is searched as a kind of restaurant.
- "Salads" and "dosas" find what the menu calls "Salad" and "Dosa".
- Asked for drinks, Genie now says plainly that no restaurant has any, in the customer's language, and keeps whatever food was asked for with it. Before, it answered in several ways, sometimes blaming the customer's diet. A test checks that the dataset really has no drinks.
- The server's own sentence "There are no … dishes, at any price" is no longer used for kinds of food the menus do not record, such as snacks or breakfast.

## The brand on every page (25 December 2026)

- A bright green, the same hue as `#367f2d`, for what grows, what is done and what has gone through: the twig, ticks, order progress, filters that are on, and "Order placed". Pink stays for prices, choices and the button to press.
- The lamp with its twig appears on empty pages, the chat, the review page, the account, credits and developer pages, and a panel at the end of Explore. Every page but the chat ends with the name, set wide, and a quote checked against the book it comes from.
- Genie's dishes are cards, dealt one at a time. Each turns over to show what the menu records, including allergens. Only dishes the server returned get a card, as before.
- Scrolling: the plate on Explore turns, and lists, photos and the vine arrive once as you reach them. Nothing is hidden while it waits, and nothing runs by itself.
- Leaves fly from the button when the server has placed an order, and at no other time.
- Add opens into − 1 + in one pill that keeps its size, so nothing beside it moves, and closes the same way. Where the button stays, a tick is drawn in it.
- Small touches: a ring leaves whatever is pressed, buttons glow softly under the pointer, a ring runs round the lamp while Genie works, and the lamp's flame leans when something lands in the cart.
- The opening is fuller: a ring of light, leaves along a green twig, and a line under the name.
- With reduced motion switched on, all of this is still there and none of it moves.
- "Where is my order?" is answered with the order's real status when the model also tried to change the cart. The change is still blocked; before, the reply spoke about the cart instead.
- The name of each new step in the chat no longer flashes as a solid bar for a moment while it fades in.
- The account page asks the server for the profile each time it opens, and saving sends only what was changed. An allergy Genie had just saved could be missing there, and pressing Save would have removed it.
- Genie is given order times as an Indian clock shows them. It had mixed a UTC time with an Indian one and could name a delivery time an hour too early.
- The cart no longer offers "Create a link" for a moment to someone who already has a group order open.
- New browser tests cover the leaves, the cards, the scrolling and the foot of the page, and a server test covers the order question. No API or database change.

## New logo, opening and live chat steps (25 December 2026)

- New logo: a genie's lamp whose flame is a leaf, with the name beside it and leaves for the dots on both i's. It is drawn once in `src/web/index.html` and used by the header, the chat, the Genie tab and the browser tab icon.
- An opening of about 2.5 seconds: the lamp lights, a twig grows along the name, and the logo moves into its place in the header. It plays once per tab, only on the front page, ends on any key or press, and becomes a short fade for people who ask for less motion (`src/web/js/intro.js`).
- While Genie works, the chat lists each finished step with what it found, and names the step it is on: thinking, looking through restaurants, collecting the dishes that fit, checking the cart and total. Every line follows a real event from the server. The seconds show from the third one.
- The cart card in the chat now waits for the reply instead of appearing halfway through.
- New browser tests cover the opening and the live steps.

## Chat walkthrough fixes (25 December 2026)

Found by using Genie as a customer in a browser and replaying a real failed chat, also with the real Sarvam model. No API, database schema or MCP tool change.

- **"300 rupay ke andar" was not read as a limit**, nor were "rupaye", "rupya", "300 se zyada nahi" and Hindi ("300 रुपये के अंदर", "३००"). Food above that budget could be added without asking.
- **"Order place bilkul mat karna" also blocked adding the dish.** It now holds back the order only.
- **A long approval was not understood**: "₹306 theek hai … ₹122 wala alternative mat lena", "main is amount ko approve karta hoon". It counts only for that exact amount. A question, a doubt or a no to the amount is still not a yes.
- **"I cancelled it" was shown when nothing was cancelled.** The sentence is removed and corrected. A false "your order has been placed" is now removed too, not only followed by a correction.
- "Show me the order again" shows the order. It can prepare the summary and nothing else.
- **"Hot Bhel Puri" found nothing**, because "hot" is the app's spice label and not part of a dish name. Spice words are now left out of a search by dish name.
- **"₹138 wala add karo … ₹122 wala mat lena" was refused as if nothing had been asked for.** Turning down another dish by its price leaves the request standing.
- Genie answers only about food ordering, answers Hindi in Devanagari, and says a dish does not fit the customer's diet or allergies instead of "unavailable". "Bhel Puri 4 kar do" counts as Hinglish.
- A sentence that names an internal tool is taken out of the reply in code.
- "Order kar do" with food in the cart always shows the bill and the yes button. Sarvam could answer it with "say yes" when nothing was prepared.
- Dish names written in Hindi letters cannot be checked against the menu, so such a list is replaced with what the menu says.
- New tests: `tests/db/customer-walkthrough.test.ts` and `tests/db/integration/customer-walkthrough.integration.test.ts`. No existing test was edited.

## New look (25 December 2026)

Frontend only: no API, database, MCP tool, ordering or safety change. Only files in `src/web` changed, no test was edited.

- **One system on every screen**: warm near-black, parchment text, one pink for what to press, what is chosen, and prices. Red only for errors and removing. Tokens are in the new `src/web/styles/tokens.css`.
- New self-hosted fonts: Young Serif for names, prices and headings, Instrument Sans for the rest.
- Ruled rows instead of outlined boxes. A filled panel is kept for the bill, the sign-in form and an order in progress.
- The menu reads like a printed one: name, dotted leader, price. The dish dialog shows the photo beside the options on wide screens.
- Order tracking keeps its height while the state changes, so the page does not jump.

## Free hosting plan (25 December 2026)

- `render.yaml` uses Render's free instance instead of a paid one. An outside monitor on `/health` keeps it awake. No app code change.
- The first deployment stopped with exit code 127: Render read the quoted start command as one program name. The start steps are now in
  `start.sh`.
- The public site is https://twiggy-genie-p87l.onrender.com.

## Cart truth and budget approval (25 December 2026)

No API, database schema or MCP tool change. New files `src/domain/pending-approval.ts` and `src/domain/claims.ts`.

### Fixed
- **"₹306 theek hai" lost the dish.** A request over the limit stored nothing, so dish and quantity lived only in the model's memory. The server now keeps them and applies them itself.
- A quantity change the model sent as `add_to_cart` failed because `restaurantId` was passed on to `update_cart_item`.
- Genie could say something was added, removed or changed when the cart had not changed. Such sentences are now replaced with what the cart holds.
- "Ek Bhel Puri kam kar do" and similar were refused. "Bhel Puri mein namak kam karo" and "Bhel Puri ki chutney hata do" are about the food and change nothing.
- "Order something nice" now gets one question and no dish.

### How budget approval works
- Going over the limit changes nothing. Genie asks one question naming the dish, quantity, restaurant and exact total.
- The dish IDs, quantities, prices, total and limit are stored with that reply, for this customer's conversation, for ten minutes.
- It counts as yes: the exact amount ("₹306 theek hai", "Haan, ₹306"), or a plain "yes", "haan kar do", "theek hai, kar do", "go ahead" as the answer to that question. **This changes the earlier rule that a plain yes never raises a limit:** a plain yes now counts, but only as the answer to a question that named the amount.
- "Yes, it's fine to go over budget" with no amount quoted gets a question, not a purchase.
- "No", "nahi", "leave it", "stay within ₹300" cancel. A new dish, quantity or budget replaces the waiting request.
- Before anything is added, price and availability are read again. A changed total is asked about again, and so is a late yes.
- A plain yes covers that cart, or less of it, and leaves the budget as it was. Naming the amount ("₹306 is fine") also raises that chat's limit to that amount, as before. Adding is not ordering: an order still needs its preview and its own yes.
- A budget saved in the profile still blocks nothing. If Genie asks about going over it and names the total, the yes is carried out the same way.

## Changing the cart by chat (25 December 2026)

No API, database or MCP tool change. New file `src/domain/cart-request.ts`; the rest is in the Genie service, its guards, the chat rules and the chat screen.

### Fixed
- **A clear "quantity 2 kar do" was refused again and again.** Any "mat" in a message ("order place mat karna") made the server read all of it as "do not change anything", and a stated quantity counted only if the message also named the dish. Now only the part it belongs to is held back.
- **A quantity is set, not added.** Whichever tool and number the model chooses, and however often it calls, a dish ends at the quantity the customer's words give. If the model calls nothing, the server makes the change itself. A refusal for diet, allergy or limit still stands, and Genie cannot call it done.
- "Order place mat karna" prepares nothing and asks nothing. "Koi nayi dish add mat karna" lets no other dish in.
- After "₹306 theek hai", the quantity that was over the limit is applied. A plain yes still never raises a limit.
- **"My preferences and saved allergies" was read as allergies to "preferences" and "saved"**, so every reply carried a warning about them. A real allergy named beside such words is still kept.
- **The allergy warning could appear twice, followed by a sentence about traces.** The model copied the server's warning from the conversation, and the server took the copy for a promise about food. Copies are now taken out before the checks.
- The warning is shown with every new dish, search, allergy question and prepared order, but not repeated when only a quantity in the cart changes. The separate yes before such an order is unchanged.
- **"How Genie got here" could hold entries without text.** Its list exists only while it is open, repeated attempts count once, a refused step says why in plain words, and broken records are left out. One of those could also stop a saved chat from opening.
- An allergy saved by Genie could be missing from an Account page opened at the same moment, and the next Save there would have removed it.
- A press of + or − made while the one before it was still being sent could be lost.

## Interaction audit (25 December 2026)

Only `src/web` and its tests changed: no API, database, MCP or safety rule.

### Changed
- **Explore keeps the list on the page, dimmed, while a new one loads.** Placeholders are only for a page with nothing yet.
- **Placeholders have the size of what replaces them**, so opening a menu no longer makes the page jump.
- **Messages say what kind they are** by icon, colour and role. Errors are read out at once and stay for eight seconds.
- **The price countdown warns in its last minute.** When it ends, the keyboard moves to the way forward.
- Changed prices and totals move briefly in the direction they went. They are never hidden.
- A dish that leaves the cart fades, and the rows under it close the gap.
- Sign-up steps change only the form. New cards, dishes and orders settle in once; what was already there keeps still.
- Saving the account says "Saved" on the button itself.
- Links and tabs answer a finger, and rows that scroll sideways come to rest at the edge of the page.
- Only the reply being written is redrawn, however long the chat is.

### Fixed
- "Please sign in again", and the reason a price could not be checked again, were hidden by the page change that followed them.
- Using or removing a location threw away account changes that were not saved yet.
- The keyboard lost its place after removing a dish, clearing the cart, saving the account, or going back a sign-up step.
- The dish dialog opened with the keyboard on Close; it now starts on the chosen option.
- On a phone, the list of earlier chats closed by itself when a reply ended.
- Coming back from Account, the tab marker slid across from the wrong tab.
- A friend's decrease in a group order looked like an increase.
- An older copy of the cart, arriving late on the live stream, could undo a press of + or − so that the next press counted from the wrong number.

## Dark theme and smoother motion (25 December 2026)

Only `src/web` and its tests changed: no API, database, MCP or safety rule.

### Changed
- **One dark theme on every screen**: charcoal surfaces, green for going ahead, yellow for prices and choices made, red only for taking something away. The colours are the tokens at the top of `src/web/styles/base.css`.
- **Less movement**: tabs change with a short fade, only opening a menu on a computer carries its photo across, and nothing keeps moving on a screen at rest. Scroll reveals, lifting cards and the turning thali are gone.
- With "reduce motion" on, things still fade, but nothing travels, turns or grows.

### Fixed
- Pressing + or − quickly made the number and the total flash to nothing.
- A slow answer about the cart could undo a press of + or − made after it was asked for.
- Choosing a diet or an allergen pushed its neighbours along.
- On a phone, the order page jumped when the status changed.
- Hover styles stuck after a tap on a touch screen.
- At 320 pixels, the checkout steps broke in the middle of a word and the search hint was cut off.

## New interface (25 December 2026)

Only `src/web` and its tests changed: no API, database, MCP or safety rule.

### Changed
- **Every customer screen was redesigned**: sign-in and sign-up, Explore, menus, the dish dialog, cart, review, tracking, My Orders, Genie, account and group orders, with one set of colours, type and controls.
- **Genie explains itself in plain words** ("Looked through restaurants"). Exact tool names and arguments are off by default; switch them on under Developer access.
- Dishes Genie suggests can be added, increased and removed on their cards.
- Tracking fills the table as the server records each step. Nothing is shown ahead of it.
- Screens update in place, so photos do not reload and the keyboard keeps its position.
- Photos for 18 more dishes, small versions for lists, and a "Photo credits" page.
- Motion stops for people who ask their device for less of it.

### Fixed
- The message naming dishes left out of "Order again" could be hidden by the page change that followed it.

## Safety and reliability pass (23 and 24 December 2026)

### Added
- **Allergies and diets said in chat** apply at once to search, menus, carts, previews, orders and MCP, in English, Hinglish and Hindi.
- **A separate yes for an allergy the data cannot check**, asked by Genie for one prepared order. Every other checkout refuses.
- **Genie can save an allergy or stricter diet, or end one said in chat**, each only after its own question and a clear yes.
- MCP: `preview_order` takes `diet` and `allergens` and returns `restrictionsApplied`; everyday allergen words ("milk", "groundnut", "wheat") work.
- Limits on new accounts and evaluation tokens.
- A second Sarvam model rewrites a reply that was cut off; the server words it itself if that fails.
- Two evaluation scenarios, a report of the simulated clock, and `scripts/check-remote.mjs` rebuilt to check a deployment.

### Fixed
- An MCP order above ₹2,000 and above the budget needed only one flag; it needs both. Client claims are stored as claims, never as approval.
- "Yes, but make it two" and a yes with another amount no longer place the order shown.
- A price limit now lasts until an order is placed; a bare yes never raises it.
- "Suggest" and "show me" no longer change the cart.
- Planted restaurant descriptions are no longer sent to MCP clients either.
- Questions about ingredients are answered from the labels, never by the model. Prices are no longer said to include delivery when they do not.
- "Don't cancel my order" counted as a request to cancel.
- A returning customer was not told that a claimed order had not been placed.
- A dish the city does not have now comes with real alternatives.
- `clear_cart` ignored unknown fields; `cancel_order` failed without a reason.
- "Lowest price" sorted restaurants by price band. It now goes by the cheapest matching dish, which is also listed first.
- Genie could show an "Add" card for a dish its reply never offered. Dish, restaurant and price must now belong to the same written option.
- A failed "Order again" emptied the cart and said nothing. The earlier cart is kept, and the order page explains and offers a retry.
- Two options of one dish could share a label; they now carry the recorded fact that differs. The Genie message box has its own row on phones.
- Many clear allergy statements restricted nothing ("peanuts could kill me", "leave out peanuts", "मुझे दूध नहीं पचता"). Unclear ones now apply too, and Genie asks about them.
- Promises such as "none of these have peanuts" reached the customer, and taking others out left half sentences.
- Screens said "Fits your preferences" and blamed the saved profile for something only said in chat.

### Changed for API users
- Unknown fields on the MCP ordering tools are refused with `UNKNOWN_FIELD`.
- `UNVERIFIED_ALLERGEN` and `ALLERGY_UNSPECIFIED` are new refusals after a customer has told Genie about such an allergy.
- No migration and no new package.

## Good-to-have and bonus features (22 December 2026)

### Added
- **"Yes" in the chat places the order**, in code. Above ₹2,000 it asks a second time.
- **Live cart beside the chat** and a readable list of tool calls.
- **Order progress pushed into the chat** over server-sent events.
- **Your usual**, learned from past orders: in Explore, in Genie and as the MCP tool `get_usual_order`.
- **Voice**: speak to Genie and hear the reply (Sarvam; the browser's own speech as a fallback).
- **Group orders**: friends add dishes through a shared link.
- **Ideas for the time of day and the weather.**
- `npm run eval:mcp`: an outside assistant tries 15 ordering tasks with traps. Two more evaluation scenarios.
- MCP: `maxTotal` (delivery included) on search, menu and preview; `whoami` returns the profile.

### Fixed
- Genie read delivery times aloud in UTC ("4:11 PM" for 9:41 PM). MCP tools now give India time.
- Genie showed the long internal order id; it now shows the same short number as My Orders.
- Friends adding dishes to a group order at the same moment could get an error.

### Changed
- **`MCP_PLACE_ORDER_CONSENT` now defaults to `client`**, as in the brief's contract. Set `app` for the earlier behaviour.
- **MCP orders above the saved budget** are refused until the client sends `acknowledgeOverBudget: true`.
- `render.yaml` expects an outside database (Neon), because Render's free one is deleted after 30 days.
- The simulator stops querying the database while no order is open.
- Migration `0007` adds the group order tables. Existing data is kept.

## Round 2 final (22 December 2026)

### Fixed
- **Dataset**: official intent 5 had been edited (Pune changed to Hyderabad). Restored.
- **Delivery time** was preparation plus a fixed 20 minutes. It now uses distance, and says from where.
- **Genie's failures looked like blank replies**: stream error events had no type.
- **Genie did not know about placed orders**, could not reduce or remove dishes, and could cancel an order nobody asked to cancel.
- **"Under ₹300"** was only a request to the model. It is now enforced in code.
- **Genie answered English messages in Hindi**, mentioned refunds, and could not tell a closed restaurant from a missing one.
- **MCP orders could never be completed** from an outside client: there was no way to see or approve them. Added a review page and an explicit consent setting.
- **Retrying a checkout** returned an error instead of the order that had been placed.
- **Hidden dishes** were left out of menus without saying so; long lists were cut silently.
- "Veg only" failed for Jain customers; `%` and `_` acted as wildcards; word order mattered in search.
- Database lock timeouts were reported as server faults; they are now "busy, try again".
- Password hashing could run more jobs at once than intended. Shutdown could hang.
- Cost was shown as 0 when the price was unknown.
- The production image could not run migrations, and the Render file was from an early phase.

### Added
- New interface with four sections (Explore, Genie Chat, Cart, My Orders), accounts, history, live tracking and voice typing.
- MCP tools `list_orders`, `update_cart_item`, `clear_cart`; `snake_case` arguments.
- Optional customer location; restaurant name and expected time on orders.
- Sign-in and chat limits, security headers, request size limit, `/health/ready`.
- Automatic order progress for demos, labelled as simulated.
- Regression, browser and scorer tests; a rebuilt evaluation with an independent judge and a hostile-model run.
- `ARCHITECTURE.md`.

### Changed for API users
- `GET /api/restaurants` also returns `total`, `hasMore` and sometimes `closedMatches`; open restaurants come first.
- Menus also return `totalDishes`, `hiddenByPreferences`, `hiddenByFilters`, `isPartialMenu`.
- In Genie's `done` event, `cart` is `null` when the turn did not touch it, and `estimatedCostUsd` is `null` when unknown.
- Migration `0006` adds customer coordinates and the order's estimated time. Existing data is kept.
