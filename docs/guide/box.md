---
title: Box
---

# Box

Connect your Box account so Crow can find, read and save files in it. You and the AI in your own
chat can list folders, search, download files and read tasks and comments. Anything that changes
Box (a new file, a new version, a new folder, a copy, a task or a comment) waits for your approval
first, on a card in the dashboard. Bots can use Box too, but only if you allow it, and only inside
folders you pick.

Your Box password never reaches Crow. Crow signs in through a small Box app of your own, and keeps
that app's codes and its access to Box only on this machine.

## Set it up

Open **Box** in the dashboard. The page walks you through five steps.

1. **A Box developer account.** Sign in to the Box Developer Console with your usual Box account.
   If Box says you can't create apps, sign up for a free Box developer account with the same email.
2. **Create the app.** Click **New App**, choose the app type for signing in as a user (OAuth 2.0),
   name it "Crow", and create it.
3. **The redirect address.** Open the app's **Configuration** tab. Paste the address the Box page
   shows into **OAuth 2.0 Redirect URI** (the page has a **Copy** button). Under
   **Application Scopes**, tick "Read all files and folders" and "Write all files and folders", and
   leave the rest off. Save.
4. **The two codes.** On the same tab, copy the **Client ID** and the **Client Secret** into the
   boxes on Crow's Box page and press **Save**. They are the app's name tag and its password.
5. **Connect.** Press **Connect Box** and allow access on Box's page. The Box page then says
   "Connected as" and your Box name.

The redirect address uses this dashboard's own address, so open the Box page at that address when
you connect. If you open it somewhere else, the page tells you which address to use. It has to be
an https address, but it does not have to be public: it only has to work in your own browser.

### If your Box is managed by your organisation

It usually works right away. If Box says the app is disabled by your administrator, send your Box
admin the app's Client ID (the Box page shows it, with a **Copy** button) and ask them to enable the
app under Admin Console > Apps > Custom Apps Manager (in newer consoles: Platform > Platform Apps >
User Authentication Apps).

## Approving changes

Every change to Box waits on a card. A bell tells you when one arrives, and the Box page links to the list under **Changes waiting for you**.
The card shows what will happen in plain words, with the file and folder names read from Box itself,
and who asked. Press **Approve** to do it, or **Not now** to drop it.

Before Crow writes anything, it checks:

- **Someone else's changes.** If a file changed in Box since Crow last saw it, the card says so,
  and **Approve** is replaced by **Replace anyway**. Replacing keeps their version in the file's
  history.
- **Locks.** A file someone has locked in Box is not saved over. The card names who holds the lock.
- **Nothing new.** A new version identical to the current one is not sent.

After the change, Crow reads it back from Box. If it matches, the card says
"Done. Crow checked it in Box." If it doesn't, the card says to check it in Box. Crow never reports a
change it could not confirm.

### Tasks and comments

Box emails each person as soon as you approve a task or a comment that mentions them, so these cards
show every person by name and Box login, the whole message, and a warning. People can only be
assigned or mentioned if they are on your list at **Box > People in Box**, and only if they can see
the file's folder. Crow never guesses someone's login.

## Bots and Box

A bot can't see Box at all until you allow it. In the Bot Builder, open the bot's **Abilities** tab:

1. Tick **Use Box (find, read and propose files)**.
2. Pick the folders it may use. The bot sees nothing in Box until you pick a folder. It can see
   everything inside the folders you pick.

A bot's changes always wait for your approval, on the same cards, with "Asked by" and the bot's name.
They also carry the line "Written from outside content: read it before you approve.", because a bot
that reads Box reads text other people wrote. Each bot can have at most 5 requests waiting.

## Disconnecting

Press **Disconnect** on the Box page. Crow deletes its copy of the Box access first, then asks Box to
cancel it; the page says whether Box confirmed. You can also remove the app in Box's own settings.

## Backups

Crow keeps the Box app's codes and access in its private `secrets` folder, not in its database. A
backup that copies that folder holds a working Box sign-in, so keep such backups private. Restoring an
old copy is harmless: Box just needs connecting again.
