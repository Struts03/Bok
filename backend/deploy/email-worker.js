/**
 * Cloudflare Email Worker: tar emot mejl till *@<INBOUND_EMAIL_DOMAIN> och skickar dem
 * oförändrade till Bok. Se DRIFT.md, "Underlag via e-post".
 *
 * Variabler i Cloudflare (Settings → Variables):
 *   BOK_URL     https://bok.dindoman.se
 *   BOK_SECRET  samma värde som INBOUND_EMAIL_SECRET (lägg den som "Secret")
 *   FALLBACK    valfri: en verifierad adress som får mejlet om Bok inte svarar, så att inget försvinner
 */
export default {
  async email(message, env) {
    const raw = await new Response(message.raw).arrayBuffer();
    let res;
    try {
      res = await fetch(`${env.BOK_URL}/inbound/email`, {
        method: 'POST',
        headers: { 'content-type': 'message/rfc822', authorization: `Bearer ${env.BOK_SECRET}`, 'x-bok-to': message.to },
        body: raw,
      });
    } catch (e) {
      res = null;
    }
    if (res && res.ok) return;
    if (res && res.status === 404) return message.setReject('Okänd adress');
    // Bok svarade inte eller gav fel: skicka vidare till reservadressen, annars studsar mejlet.
    if (env.FALLBACK) return message.forward(env.FALLBACK);
    message.setReject(`Underlaget kunde inte tas emot just nu (${res ? res.status : 'inget svar'}). Försök igen senare.`);
  },
};
