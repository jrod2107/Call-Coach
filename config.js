window.COACH_CONFIG = {
  supabaseUrl: "https://skwgnvxjwfrkgzxrdfhe.supabase.co",
  supabaseAnonKey: "sb_publishable_3N-tsu-oX4DZyDdsYt5gSA_hSDbexOa",
  rcClientId: "4W6MJepbEDpcWqgiF5BSk9",
  rcServer: "https://platform.ringcentral.com",
  playRemoteAudio: false,
  autoCoachDefault: false,
  deepgramModel: "nova-3",
  keyterms: ["Whirlpool","Maytag","KitchenAid","Frigidaire","Electrolux","Samsung","LG","Bosch","Sub-Zero","Thermador","Viking","Miele","Speed Queen","San Marcos","Kyle","Buda","Wimberley","Dripping Springs","New Braunfels","Lockhart","Seguin","Canyon Lake","diagnostic fee","ice maker","defrost","compressor","igniter","French door"]
};

/* Run every server function next to the database (us-east-2, Ohio) instead of the place nearest the person.
   Without this, staff overseas get their functions run far away (Singapore for the Philippines), and every
   database step inside the function crosses the ocean and back. This only changes where the function runs,
   never who may use it: each function still checks the caller's role itself. */
(function(){
  var C=window.COACH_CONFIG,REGION='us-east-2',BASE=C.supabaseUrl+'/functions/v1/',f=window.fetch;
  if(!f||f.__region)return;
  function pin(u){return u.indexOf(BASE)===0&&u.indexOf('forceFunctionRegion=')<0?u+(u.indexOf('?')<0?'?':'&')+'forceFunctionRegion='+REGION:u}
  var w=function(input,init){
    try{
      if(typeof input==='string')input=pin(input);
      else if(input instanceof URL)input=pin(input.href);
      else if(input&&input.url){var u=pin(input.url);if(u!==input.url)input=new Request(u,input)}
    }catch(e){}
    return f.call(this,input,init);
  };
  w.__region=true;window.fetch=w;
})();
