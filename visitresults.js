/* visitresults.js: the one copy of the words for how a visit ended and why we went, shared by Home and End of day.

   The database works out why we went and adds up the day (see supabase/migrations/20270101000000_visit_results.sql).
   This file only names things and calls it. Who may see or change anything is decided by the database, never here. */
(function(){
  if(window.VisitResults)return;
  const OUTCOMES=[['fixed','Done, nothing needed'],['needs_part','Needs a part'],['return_visit','Needs a return visit'],['diagnosed','Diagnostic only'],['quote_given','Quote given, customer deciding'],['no_one_home','No one home'],['declined','Customer declined'],['other','Other']];
  const PAIDS=[['yes','Collected'],['no','Not collected'],['not_due','Nothing due today']];
  const WHY={first:'First visit',part_install:'Part install',callback:'Callback',install:'New appliance install',other_return:'Other return trip'};
  window.VisitResults={OUTCOMES,PAIDS,WHY,OUT:Object.fromEntries(OUTCOMES),PAID:Object.fromEntries(PAIDS),
    whyWord:r=>r.why==='callback'&&r.callback!=='yes'?'Possible callback':WHY[r.why]||r.why,
    /* One row per job per day, and one row of numbers per day (office only). Both return {data,error}. */
    list:(SB,from,to)=>SB.rpc('visit_results',{p_from:from,p_to:to||from}),
    counts:(SB,from,to)=>SB.rpc('daily_visit_counts',{p_from:from,p_to:to||from}),
    setWhy:(SB,job,day,why)=>SB.rpc('set_visit_why',{p_job:job,p_date:day,p_why:why}),
    confirm:(SB,job,day,yes)=>SB.rpc('confirm_callback',{p_job:job,p_date:day,p_yes:yes}),
    setOutcome:(SB,job,day,outcome)=>SB.rpc('set_visit_outcome',{p_job:job,p_date:day,p_outcome:outcome})};
})();
