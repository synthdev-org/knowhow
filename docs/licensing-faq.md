# Licensing FAQ

This page is a plain-language summary. It is not the licence. If it and `LICENSE` disagree,
`LICENSE` wins. It is not legal advice.

## Is knowhow free?

Yes, for an individual, and for a company or organization that is below **both** of these limits:

- fewer than **50 employees**, and
- annual revenue below **£5,000,000**.

Both are counted across the whole corporate group, not per subsidiary or business unit. If either
limit is reached, you need a separate commercial licence from the licensor.

When you are below both limits, you can use every capability of the software made available under
`LICENSE`, with no signup. The licensor may also offer additional features or services separately
under a commercial licence. Those are not part of the software that `LICENSE` covers.

## My company is over a limit. What now?

You need a commercial licence from the licensor (Mystery Digital Limited) before you use knowhow
for or on behalf of your company. That includes self-hosting it for internal use. Until you hold
one, your licence does not cover that use (see "Termination" in `LICENSE`).

To ask for one, email admin@mystery.digital.

## Can I self-host it for my own team?

Yes, if your company is below both limits. The same applies if you are an individual using it for
yourself. Above a limit, internal self-hosting also needs a commercial licence.

## Can I run it as a service for other people?

Not without a commercial licence. `LICENSE` does not allow you to provide the software to third
parties as a hosted or managed service that gives users access to any substantial set of its
features. This applies whatever size you are. Running it for your own team or company is not
hosting it for third parties.

## Is it open source?

The server is **source-available**, not open source in the OSI sense: you can read, copy, modify
and distribute it, but the size limit above restricts who may use it.

## Which parts are MIT?

The client libraries and framework integrations are separate packages under the **MIT** licence.
Each carries its own `LICENSE` file:

- `packages/client` (`@knowhow/client`)
- `packages/client-py` (`knowhow-client`)
- `packages/integrations/*`, where present

Using one of these in your own code does not put your code under the server's licence. Connecting
to a knowhow server is still subject to the server's licence for whoever runs the server.

## Is single sign-on (SSO) included?

No. SSO is an enterprise feature. It is not in this repository: it is a separate plugin delivered to customers under the
commercial licence. Without it, the server works as normal and everyone signs in with a password. There are no licence keys
and no checks in the server: SSO is available when the plugin is installed. To ask for it, email admin@mystery.digital.

## Do I have to keep the notices?

Yes. Do not remove or hide the licensor's copyright or licence notices. If you pass the software to
someone else, give them the licence terms too. If you modify it, say so in prominent notices.

## What happens if I break the terms?

Your licence ends automatically. If the licensor sends notice of a violation and you stop within 30
days, the licence is reinstated retroactively. A second violation after reinstatement ends it
permanently.

## Which law applies?

The law of England and Wales, with exclusive jurisdiction of its courts.
