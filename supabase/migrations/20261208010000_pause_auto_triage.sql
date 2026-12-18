-- Pause the automatic AI triage (Jake, 2026-12-08). The Anthropic credit ran out and Jake wants the automatic
-- background drafts off for now. Triage can still be asked for by hand on the Triage page.
-- Email work-order import (work-order-collect and its reader) stays on.
-- Already applied on the live database on 2026-12-08. To turn it back on: active := true.
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'job-triage-auto'), active := false);
