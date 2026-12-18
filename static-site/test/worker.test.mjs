import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';
const env={WORDPRESS_ORIGIN:'https://cms.dubaixtra.com',ASSETS:{fetch:async()=>new Response('static')}};
test('Standard needs consent and verified payment, including on webhook retries',async t=>{
  const storage=new Map();
  const bucket={
    async head(k){return storage.has(k)},
    async get(k){return storage.get(k)},
    async put(k,body,opt={}){
      if(opt.onlyIf&&storage.has(k))return null;
      storage.set(k,{body,...opt});return {};
    },
    async delete(keys){for(const k of [keys].flat())storage.delete(k)}
  };
  const config={...env,DX_BILLING:'stripe',DX_CMS_TOKEN:'private',STRIPE_WEBHOOK_SECRET:'secret',DX_PAYMENT_LINK_ID:'plink_test',DX_PENDING:bucket};
  const origin='https://dubaixtra.com';
  const session={livemode:true,payment_link:'plink_test',mode:'subscription',status:'complete',
    amount_total:20000,amount_subtotal:20000,currency:'aed',payment_status:'unpaid',subscription:'sub_test'};
  let drafts=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).endsWith('/submit-listing/'))return new Response('<input name="dx_listing_nonce" value="nonce">');
    drafts++;
    assert.equal(options.headers['X-DX-Submission'],'private');
    assert.match(options.body.get('contact_name'),/Stripe paid sub_test/);
    assert.equal(await options.body.get('business_logo').text(),'logo');
    return Response.redirect('https://cms.dubaixtra.com/submit-listing/?dx_submitted=1',302);
  });
  const form=new FormData();
  for(const [k,v] of Object.entries({action:'dx_submit_listing',dx_plan:'standard',contact_name:'Test',business_name:'Example',contact_email:'test@example.com',dx_listing_nonce:'nonce'}))form.set(k,v);
  form.set('business_logo',new Blob(['logo']),'logo.png');
  const submit=()=>worker.fetch(new Request(origin+'/wp-admin/admin-post.php',{method:'POST',headers:{origin},body:form}),config);
  assert.equal((await submit()).status,400);
  form.set('annual_consent','yes');
  form.set('dx_plan','premium');
  assert.equal((await submit()).status,400);
  form.set('dx_plan','standard');
  const redirect=await submit();
  assert.equal(redirect.status,303);
  const target=new URL(redirect.headers.get('location'));
  assert.equal(target.origin+target.pathname,'https://buy.stripe.com/8x200jbc358Y3Ldas53F60c');
  const id=session.client_reference_id=target.searchParams.get('client_reference_id');
  const {createHmac}=await import('node:crypto');
  function hook(overrides={},bad=false){
    const raw=JSON.stringify({type:'checkout.session.completed',livemode:true,data:{object:{...session,...overrides}}});
    const time=Math.floor(Date.now()/1000);
    const sig=bad?'bad':createHmac('sha256','secret').update(time+'.'+raw).digest('hex');
    return worker.fetch(new Request(origin+'/listing-payment/webhook',{method:'POST',body:raw,headers:{'stripe-signature':'t='+time+',v1='+sig}}),config);
  }
  await hook();
  session.payment_status='paid';
  assert.equal((await hook({},true)).status,400);
  for(const change of [{livemode:false},{amount_total:100},{currency:'usd'},{payment_link:'plink_wrong'},{mode:'payment'},{client_reference_id:'invalid'}])await hook(change);
  assert.equal(drafts,0);
  assert.equal((await hook()).status,200);
  assert.equal((await hook()).status,200);
  assert.equal(drafts,1);
  assert.equal(storage.has('pending/'+id),false);
});
test('static previews are noindex; production remains indexable',async()=>{
  const preview=await worker.fetch(new Request('https://preview.pages.dev/directory/'),env);
  assert.equal(preview.headers.get('x-robots-tag'),'noindex, nofollow');
  const production=await worker.fetch(new Request('https://dubaixtra.com/directory/'),env);
  assert.equal(production.headers.get('x-robots-tag'),null);
});
test('admin is sent directly to the backend without forwarding credentials',async()=>{
  const r=await worker.fetch(new Request('https://dubaixtra.com/wp-admin/'),env);
  assert.equal(r.status,302); assert.equal(r.headers.get('location'),'https://cms.dubaixtra.com/wp-admin/');
});
test('foreign form origins and unrelated actions are rejected',async()=>{
  const foreign=await worker.fetch(new Request('https://dubaixtra.com/wp-admin/admin-post.php',{method:'POST',headers:{origin:'https://evil.example'},body:'x'}),env);
  assert.equal(foreign.status,403);
  const invalid=await worker.fetch(new Request('https://dubaixtra.com/wp-admin/admin-post.php',{method:'POST',headers:{origin:'https://dubaixtra.com'},body:new URLSearchParams({action:'delete_user'})}),env);
  assert.equal(invalid.status,400);
});
test('live form nonce is not cached and backend URLs are rewritten',async(t)=>{
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    assert.equal(options.headers.get('cookie'),null);assert.equal(options.headers.get('authorization'),null);
    return new Response('<form action="https://cms.dubaixtra.com/wp-admin/admin-post.php"><input value="fresh-nonce"></form>',{headers:{'content-type':'text/html','set-cookie':'private=1'}});
  });
  const r=await worker.fetch(new Request('https://dubaixtra.com/submit-listing/',{headers:{cookie:'wordpress_logged_in=secret',authorization:'secret'}}),env);
  assert.equal(r.headers.get('cache-control'),'no-store');assert.equal(r.headers.get('set-cookie'),null);
  assert.match(await r.text(),/https:\/\/dubaixtra.com\/wp-admin\/admin-post.php/);
});
test('successful submission redirects back to public confirmation page',async(t)=>{
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:302,headers:{location:'https://cms.dubaixtra.com/submit-listing/?dx_submitted=1#submit-form-section'}}));
  const r=await worker.fetch(new Request('https://dubaixtra.com/wp-admin/admin-post.php',{method:'POST',headers:{origin:'https://dubaixtra.com'},body:new URLSearchParams({action:'dx_submit_listing',dx_plan:'standard',contact_name:'Example'})}),env);
  assert.equal(r.headers.get('location'),'https://dubaixtra.com/submit-listing/?dx_submitted=1#submit-form-section');
});

test('search uses the built index so Git-only posts are included',async()=>{
 let target;
 const r=await worker.fetch(new Request('https://dubaixtra.com/?s=Five+Iron'),{...env,ASSETS:{fetch:async(req)=>{target=req.url;return new Response('search');}}});
 assert.equal(new URL(target).pathname,'/search/');assert.equal(new URL(target).searchParams.get('s'),'Five Iron');assert.equal(await r.text(),'search');
});
test('annual plan is required and unrecognised values never reach WordPress',async(t)=>{
  const upstream=t.mock.method(globalThis,'fetch',async()=>new Response('unexpected'));
  for(const plan of ['', 'free']) {
    const body=new URLSearchParams({action:'dx_submit_listing',contact_name:'Test',dx_plan:plan});
    const result=await worker.fetch(new Request('https://dubaixtra.com/wp-admin/admin-post.php',{method:'POST',headers:{origin:'https://dubaixtra.com'},body}),env);
    assert.equal(result.status,400);
  }
  assert.equal(upstream.mock.callCount(),0);
});
