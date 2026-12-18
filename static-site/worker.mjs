// Store uploads in chunks below D1's row limit. Purge expired, abandoned checkouts.
function submissions(db) {
  const sql=(q,...args)=>db.prepare(q).bind(...args);
  return {
    head:key=>sql('SELECT id FROM dx_checkout WHERE id=? LIMIT 1',key).first(),
    async get(key) {
      const {results}=await sql('SELECT body,mime FROM dx_checkout WHERE id=? ORDER BY part',key).all();
      if(!results.length)return null;
      return {body:new Blob(results.map(r=>new Uint8Array(r.body))),httpMetadata:{contentType:results[0].mime}};
    },
    async put(key,value,options={}) {
      if(options.onlyIf) {
        const r=await sql('INSERT OR IGNORE INTO dx_checkout (id,part) VALUES (?,0)',key).run();
        return r.meta.changes>0;
      }
      if(typeof value==='string')return sql('INSERT INTO dx_checkout (id,part,reference) VALUES (?,0,?)',key,value).run();
      const ops=[sql("DELETE FROM dx_checkout WHERE id LIKE 'pending/%' AND created<unixepoch()-259200 AND NOT EXISTS (SELECT 1 FROM dx_checkout c WHERE c.id='processing/'||substr(dx_checkout.id,9)) AND 1=?",1)];
      for(let pos=0;pos<value.byteLength;pos+=524288)ops.push(sql('INSERT INTO dx_checkout(id,part,body,mime) VALUES (?,?,?,?)',key,pos,value.slice(pos,pos+524288),options.httpMetadata.contentType));
      return db.batch(ops);
    },
    delete:keys=>db.batch([keys].flat().map(key=>sql('DELETE FROM dx_checkout WHERE id=?',key)))
  };
}
const billingEnabled = env => env.DX_BILLING === 'stripe';
const message = (text,status=200)=>new Response(text,{status,headers:{'cache-control':'no-store','content-type':'text/plain; charset=utf-8'}});
const listingLink = 'https://buy.stripe.com/8x200jbc358Y3Ldas53F60c';
async function checkout(env,form) {
  const email=String(form.get('contact_email')||'').trim();
  if(form.get('annual_consent')!=='yes'||!form.get('business_name')?.trim()||!/^\S+@\S+\.\S+$/.test(email))
    return message('Please complete your details and confirm annual renewal.',400);
  const wp=await fetch(new URL('/submit-listing/',env.WORDPRESS_ORIGIN));
  if(!wp.ok)throw Error('Missing form');
  const nonce=(await wp.text()).match(/name="dx_listing_nonce"\s+value="([^"]+)"/)?.[1];
  if(!nonce||nonce!==form.get('dx_listing_nonce'))return message('Please refresh the listing page and retry.',400);
  const reference='dx_'+crypto.randomUUID();
  const data=new Response(form);
  const bytes=await data.arrayBuffer();
  if(bytes.byteLength>10*1024*1024)return message('Upload too large',413);
  await env.DX_PENDING.put('pending/'+reference,bytes,{
    httpMetadata:{contentType:data.headers.get('content-type')}
  });
  const url=new URL(listingLink);
  url.searchParams.set('client_reference_id',reference);
  return new Response(null,{status:303,headers:{location:url.href,'cache-control':'no-store','referrer-policy':'no-referrer'}});
}
async function validEvent(request,secret) {
  const parts=(request.headers.get('stripe-signature')||'').split(',');
  const timestamp=parts.find(p=>p.startsWith('t='))?.slice(2);
  if(!timestamp||!(Math.abs(Date.now()/1000-Number(timestamp))<300))return null;
  const raw=await request.text(), enc=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  for(const part of parts) {
    if(!/^v1=[a-f0-9]{64}$/.test(part))continue;
    const sig=Uint8Array.from(part.slice(3).match(/../g),v=>parseInt(v,16));
    if(await crypto.subtle.verify('HMAC',key,sig,enc.encode(timestamp+'.'+raw)))return JSON.parse(raw);
  }
  return null;
}
async function payment(request,env) {
  if(request.method!=='POST')return message('POST required',405);
  const event=await validEvent(request,env.STRIPE_WEBHOOK_SECRET);
  if(!event)return message('Invalid signature',400);
  if(!['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type))return message('Ignored');
  const s=event.data?.object;
  const id=s?.client_reference_id;
  if(s?.payment_link!==env.DX_PAYMENT_LINK_ID || !/^dx_[a-f0-9-]{36}$/.test(id))return message('Unrelated checkout');
  if(!event.livemode||!s.livemode||s.status!=='complete'||s.payment_status!=='paid'||
     s.mode!=='subscription'||!/^sub_[a-zA-Z0-9]+$/.test(s.subscription)||s.currency!=='aed'||
     s.amount_total!==20000||s.amount_subtotal!==20000)return message('Not eligible');
  const bucket=env.DX_PENDING;
  const success=()=>message('OK');
  if(await bucket.head('done/'+id))return success();
  const pending=await bucket.get('pending/'+id);
  if(!pending)return message('Missing submission',503);
  const form=await new Response(pending.body,{headers:{'content-type':pending.httpMetadata.contentType}}).formData();
  const page=new URL('/submit-listing/',env.WORDPRESS_ORIGIN);
  const nonce=(await (await fetch(page)).text()).match(/name="dx_listing_nonce"\s+value="([^"]+)"/)?.[1];
  if(!nonce)throw Error('Missing nonce');
  form.set('dx_listing_nonce',nonce);
  form.set('contact_name',form.get('contact_name')+' [Stripe paid '+s.subscription+']');
  // Never send a second draft if Stripe retries during an ambiguous CMS timeout.
  const claim=await bucket.put('processing/'+id,'started',{onlyIf:{etagDoesNotMatch:'*'}});
  if(!claim)return (await bucket.head('done/'+id))?success():message('Payment received. Review is pending. Please do not pay again.',503);
  const r=await fetch(new URL('/wp-admin/admin-post.php',page),{method:'POST',body:form,redirect:'manual',headers:{'X-DX-Submission':env.DX_CMS_TOKEN,origin:page.origin,referer:page.href}});
  if(![302,303].includes(r.status)||new URL(r.headers.get('location')||'',page).searchParams.get('dx_submitted')!=='1'){
    if(r.status===302||r.status===303)await bucket.delete('processing/'+id);
    throw Error('Draft not confirmed');
  }
  await bucket.put('done/'+id,s.subscription);
  await bucket.delete(['pending/'+id,'processing/'+id]);
  return success();
}

const plans = new Map([['standard', 'Standard - AED 200 per year'], ['premium', 'Premium - AED 800 per year']]);

// The listing page is served by WordPress at request time, outside the static build.
function annualListings(html, stripeOn) {
  const field = `<div class="dx-form-row">
    <label class="dx-form-label" for="dx-plan">Annual listing plan <span class="dx-required" aria-label="required">*</span></label>
    <select id="dx-plan" name="dx_plan" class="dx-form-input" required>
      <option value="">Choose your plan</option>
      ${Array.from(plans, ([key, label]) => `<option value="${key}">${label}</option>`).join('')}
    </select>
  </div>
  <script>
    document.querySelectorAll('a[data-dx-plan]').forEach(function(link) {
      link.addEventListener('click', function() {
        document.getElementById('dx-plan').value = link.dataset.dxPlan;
      });
    });
  </script>`;
  const page = html
    .replace('Free Listing or Premium', 'Standard or Premium')
    .replace('Free vs Premium', 'Standard vs Premium')
    .replace('>Free</span>', '>Standard</span>')
    .replace('>$0<span', '>AED 200<span').replace(' / forever', ' / year')
    .replace('Everything in Free', 'Everything in Standard')
    .replace('href="#submit-form" class="dx-btn dx-btn-outline">Get Started Free', 'href="#submit-form-section" data-dx-plan="standard" class="dx-btn dx-btn-outline">Choose Standard')
    .replace('href="#submit-form" class="dx-btn dx-btn-primary">Go Premium', 'href="#submit-form-section" data-dx-plan="premium" class="dx-btn dx-btn-primary">Choose Premium')
    .replace('between Free and Premium', 'between Standard and Premium')
    .replace('Free is a basic', 'Standard is a basic')
    .replace('from Free to Premium', 'from Standard to Premium')
    .replace('Existing free listings', 'Standard listings')
    .replace('Free listings can', 'Standard listings can')
    .replace('Premium is billed annually at AED 800', 'Annual fees are AED 200 for Standard and AED 800 for Premium')
    .replace('Free listings are free, forever. Premium is AED 800 a year, billed once, no auto-renewal.', 'Standard costs AED 200 per year and Premium costs AED 800 per year. Neither plan renews automatically.')
    .replace('Most listings go live within 48 hours of submission.', 'We review submissions within 48 hours.')
    .replace('We will review your listing and get it live within 48 hours.', 'We will review your listing within 48 hours and email you about payment.')
    .replace('Listings go live within 48 hours, free of charge. We will email you with next steps.', 'We will email an invoice for your selected annual plan. No automatic renewal.')
    .replace('Submit Listing →', 'Submit for review →')
    .replace('name="action" value="dx_submit_listing">', '$&' + field);
  if(!stripeOn)return page;
  return page
    .replaceAll('href="#submit-form"','href="#submit-form-section"')
    .replace(/Yes\. We accept AED,[^<]+/, 'Yes. Pay AED 200 through Stripe to submit a Standard listing. It renews annually until cancelled. Contact us before your renewal date to cancel.')
    .replace('Neither plan renews automatically.', 'Standard renews annually until cancelled. Ask us about Premium upgrades.')
    .replace('We will email an invoice for your selected annual plan. No automatic renewal.', 'We receive your listing for review only after Stripe confirms payment. Payment does not guarantee publication.')
    .replace('We will review your listing within 48 hours and email you about payment.', 'We will be in touch within 48 hours of payment.')
    .replace(/<a [^>]+data-dx-plan="premium"[^>]*>Choose Premium<\/a>/, '<p>Contact us about upgrading an existing Standard listing.</p>')
    .replace(/<option value="">Choose your plan<\/option>/,'')
    .replace(/<option value="premium">[^<]+<\/option>/,'')
    .replace('<div class="dx-form-actions">', `<div class="dx-form-row">
      <label style="display:flex;align-items:flex-start;gap:12px;line-height:1.55"><input style="width:20px;height:20px;flex:none" type="checkbox" name="annual_consent" value="yes" required> I agree to pay AED 200 now and every year until cancelled. Contact Dubai Xtra before renewal to cancel. My listing will be submitted for review once payment is confirmed.</label>
    </div><div class="dx-form-actions">`)
    .replace('Submit for review →</button>', 'Continue to Stripe · AED 200/year →</button>');
}

const PUBLIC_HOSTS = new Set(['dubaixtra.com', 'www.dubaixtra.com']);
export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    if(billingEnabled(env)&&env.DX_DB)env={...env,DX_PENDING:submissions(env.DX_DB)};
    if(billingEnabled(env)){
      if(!env.DX_PENDING||!env.DX_CMS_TOKEN||!env.DX_PAYMENT_LINK_ID||!env.STRIPE_WEBHOOK_SECRET){
        if(['/listing-payment/webhook','/wp-admin/admin-post.php','/submit-listing/'].includes(url.pathname))return message('Checkout temporarily unavailable.',503);
      }
      if(url.pathname==='/listing-payment/webhook'){
        try{return await payment(request,env);}
        catch{return message('Could not confirm submission',503);}
      }
    }
    const origin=env.WORDPRESS_ORIGIN;
    const backend=origin ? new URL(origin) : null;
    if(backend && (backend.protocol!=='https:' || backend.origin===url.origin)) return new Response('Invalid backend configuration',{status:503});
    const isAdmin=/^\/(?:wp-admin(?:\/|$)|wp-login\.php)/.test(url.pathname) && url.pathname!=='/wp-admin/admin-post.php';
    if(isAdmin) return backend ? Response.redirect(new URL(url.pathname+url.search,backend),302) : new Response('Admin connection pending',{status:503});
    if(billingEnabled(env)&&url.pathname==='/wp-admin/admin-post.php'&&request.method!=='POST')return message('POST required',405);
    const dynamic=url.pathname==='/submit-listing/' || url.pathname==='/wp-admin/admin-post.php' || url.pathname==='/wp-comments-post.php' || url.searchParams.has('comments');
    if(dynamic) {
      if(!backend) return new Response('Submissions are being connected. Please try again shortly.',{status:503});
      if(!['GET','HEAD','POST'].includes(request.method)) return new Response('Method not allowed',{status:405});
      let listing;
      if(request.method==='POST') {
        if(request.headers.get('origin')!==url.origin) return new Response('Invalid form origin',{status:403});
        const size=Number(request.headers.get('content-length')||0);
        if(size>10*1024*1024) return new Response('Upload too large',{status:413});
        if(!['/wp-admin/admin-post.php','/wp-comments-post.php'].includes(url.pathname)) return new Response('Method not allowed',{status:405});
        if(url.pathname==='/wp-admin/admin-post.php') {
          const form=await request.clone().formData();
          if(form.get('action')!=='dx_submit_listing') return new Response('Invalid form action',{status:400});
          const plan = plans.get(form.get('dx_plan'));
          if(!plan) return new Response('Please reload the listing page and choose an annual plan.',{status:400});
          // WordPress includes this private submitter field in draft notifications.
          // Never set the public tier or mark an application paid on submission.
          const name = form.get('contact_name');
          if(typeof name !== 'string' || !name.trim()) return new Response('Contact name required',{status:400});
          form.set('contact_name', name.trim() + ' [' + plan + ']');
          if(billingEnabled(env)){
            if(form.get('dx_plan')!=='standard'||form.getAll('action').length!==1||form.getAll('dx_plan').length!==1)return message('A paid Standard listing is required.',400);
            try{return await checkout(env,form);}
            catch{return message('Checkout is temporarily unavailable. Please try again later.',503);}
          }
          listing = form;
        }
      }
      const target=new URL(url.pathname+url.search,backend);target.searchParams.delete('comments');
      const headers=new Headers(request.headers);
      // Public forms never forward an admin session or client authentication to WordPress.
      for(const key of ['cookie','authorization','host','cf-connecting-ip','x-forwarded-for']) headers.delete(key);
      headers.set('origin',backend.origin);headers.set('referer',new URL('/submit-listing/',backend).href);
      if(listing) {
        headers.delete('content-type');
        headers.delete('content-length');
      }
      const upstream=await fetch(target,{method:request.method,headers,body:request.method==='POST'?(listing || request.body):undefined,redirect:'manual'});
      const out=new Headers(upstream.headers);
      out.delete('set-cookie');out.delete('content-length');out.set('cache-control','no-store');
      if(!PUBLIC_HOSTS.has(url.host))out.set('x-robots-tag','noindex, nofollow');
      const location=out.get('location');
      if(location) {
        const dest=new URL(location,target);
        if(dest.origin===backend.origin || PUBLIC_HOSTS.has(dest.host)) out.set('location',url.origin+dest.pathname+dest.search+dest.hash);
      }
      if((out.get('content-type')||'').includes('text/html')) {
        let html=await upstream.text();
        if(url.pathname==='/submit-listing/') html=annualListings(html,billingEnabled(env));
        for(const host of [backend.origin,'https://dubaixtra.com','http://dubaixtra.com'])html=html.replaceAll(host,url.origin);
        return new Response(html,{status:upstream.status,headers:out});
      }
      return new Response(upstream.body,{status:upstream.status,headers:out});
    }
    if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405});
    if(url.searchParams.has('s')) url.pathname='/search/';
    const response=await env.ASSETS.fetch(new Request(url,request));
    const result=new Response(response.body,response);
    if(!PUBLIC_HOSTS.has(url.host))result.headers.set('x-robots-tag','noindex, nofollow');
    return result;
  }
};
