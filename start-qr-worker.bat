@echo off
cd /d "%~dp0"
echo Starting High Reach WhatsApp QR Worker (No Docker)...
echo Ensure .env.local contains SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
npm run worker
pause
