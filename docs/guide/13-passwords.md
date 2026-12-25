---
title: Saved logins
group: Work for you
summary: Save a login once and Argus signs in to that site for you, without the AI ever seeing the password.
---

Argus can keep your logins and use them to sign in to sites in [its browser](guide:browser). The AI never sees a password or a code: Argus types them into the page itself. You don't need a password manager. If you use Proton Pass, Argus can use that too.

## Saving a login

- **By signing in.** Sign in to a site yourself in the built-in browser. A line under the address bar asks **Save this login?** Press **Save**, **Not now** or **Never for this site**. If you sign in later with a new password, it offers to update the saved one.
- **By typing it in.** In [Settings → Passwords](settings:passwords), press **Add** and enter the website, username and password.

If the site asks for a 6-digit code from an authenticator app, you can also paste that site's setup key into **One-time code key**. Argus can then fill the code as well.

Some sign-ins don't bring up the question: ones in a small pop-up window, such as “Sign in with Google”, and ones in a box that belongs to another site. Add those in Settings. Saving is only for the built-in browser, not Argus's Chrome; a saved login works in both.

## Using it

- “Log me in to the library site.”
- “Sign in to my university account.”

Argus shows a card naming the site and the account. Approve it, and it fills the form and submits.

Things it leaves to you: picture puzzles (“select all the buses”), a tap on your phone, and anything else a site asks for beyond the password and the code.

**Signing in yourself:** when the tab in front has a saved login, a key button appears at the end of the address bar. It fills the form and leaves the last press to you. If there are several logins for the site, pick one from the line under the bar.

## Changing or removing one

Settings → Passwords lists every saved login. The pencil opens one to change or remove it. A saved password is never shown again; type a new one to replace it.

## What keeps it safe

- **The AI never sees secrets.** It learns only which logins exist and how the sign-in ended.
- **The site has to match.** A password is filled only on the site saved with that login, over a secure connection. Lookalike addresses get nothing.
- **It asks every time**, in every mode, unless the site is on your Always OK list.
- **No sign-up or change-password forms.** It fills sign-in forms only.
- **They stay on this PC, encrypted.** The passwords are locked to your Windows account, so a copy of the file is no use to anyone else.

Two things to know. Another program running on this PC as you could still get at them, as it can with the passwords any browser saves. And they aren't in [backups](guide:backups): on a new PC, or after resetting your Windows account, you'd save them again.

## Always OK

For sites you don't want to be asked about, add them under Settings → Passwords → Always OK. Only the PC app can change this list.

## Proton Pass, if you use it

Argus can also use the logins in one Proton Pass vault. If a site has a login saved in Argus too, Argus uses its own.

1. In Proton Pass, make a vault called **Argus** and move into it only the logins Argus may use. Each needs its website saved. Argus reads no other vault. You can change the vault's name in Settings → Passwords → Vault.
2. In [Settings → Passwords](settings:passwords), press **Install**. A window runs Proton's own installer.
3. Press **Sign in**. A window opens Proton's sign-in; Argus never sees or stores your Proton password.

**Lock now**, on the PC or the phone, shuts that vault until you sign in or unlock again. Settings → Passwords → Lock by itself can lock it after a number of hours without a sign-in. Neither one locks the logins saved in Argus.

## Recent sign-ins

The same page lists each sign-in Argus did: the site, when, and who approved it.
