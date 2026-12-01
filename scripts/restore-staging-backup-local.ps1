Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$backupPath = 'C:\Users\91797\AppData\Local\SmartExit\Backups\34FR7R6-20261201-060455\staging.dump.dpapi'
$manifestPath = 'C:\Users\91797\AppData\Local\SmartExit\Backups\34FR7R6-20261201-060455\backup-manifest.json'
$pgBin = 'C:\Program Files\PostgreSQL\17\bin'
$runId = [Guid]::NewGuid().ToString('N')
$workRoot = Join-Path $env:TEMP "smartexit-local-restore-$runId"
$logRoot = Join-Path $env:TEMP "smartexit-local-restore-log-$runId"
$dataRoot = Join-Path $workRoot 'data'
$archivePath = Join-Path $workRoot 'staging.dump'
$passwordFile = Join-Path $workRoot 'initdb-password.txt'
$stepLogPath = Join-Path $logRoot 'steps.log'
$script:stepNumber = 0
$script:databasePassword = $null
$script:serverStarted = $false
$script:port = Get-Random -Minimum 55000 -Maximum 61000
$script:summary = New-Object System.Collections.Generic.List[string]

function Set-PrivateDirectoryAcl {
    param([Parameter(Mandatory = $true)][string]$Path)

    $directory = New-Item -ItemType Directory -Path $Path -Force
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
    $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $propagation = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    foreach ($sid in @($currentSid, $systemSid)) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $sid,
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            $inheritance,
            $propagation,
            $allow
        )
        [void]$acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $directory.FullName -AclObject $acl
}

function Quote-ProcessArgument {
    param([Parameter(Mandatory = $true)][string]$Value)

    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') {
        return $Value
    }
    $escaped = $Value -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function Invoke-BoundedNative {
    param(
        [Parameter(Mandatory = $true)][string]$Step,
        [Parameter(Mandatory = $true)][string]$Executable,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][int]$TimeoutSeconds
    )

    $script:stepNumber++
    $stdoutPath = Join-Path $workRoot ('step-{0:D2}.stdout.log' -f $script:stepNumber)
    $stderrPath = Join-Path $workRoot ('step-{0:D2}.stderr.log' -f $script:stepNumber)
    $quotedArguments = @($Arguments | ForEach-Object { Quote-ProcessArgument -Value $_ }) -join ' '
    $commandSummary = ('{0} {1}' -f [IO.Path]::GetFileName($Executable), $quotedArguments)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $process = New-Object System.Diagnostics.Process
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $env:ComSpec
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.WorkingDirectory = $workRoot
    $shellCommand = '"{0}" {1} 1>"{2}" 2>"{3}"' -f $Executable, $quotedArguments, $stdoutPath, $stderrPath
    $startInfo.Arguments = '/d /s /c "' + $shellCommand + '"'
    foreach ($name in @($startInfo.EnvironmentVariables.Keys | Where-Object { $_ -like 'PG*' })) {
        [void]$startInfo.EnvironmentVariables.Remove($name)
    }
    $startInfo.EnvironmentVariables['PGHOST'] = '127.0.0.1'
    $startInfo.EnvironmentVariables['PGPORT'] = [string]$script:port
    $startInfo.EnvironmentVariables['PGUSER'] = 'postgres'
    $startInfo.EnvironmentVariables['PGDATABASE'] = 'postgres'
    if ($script:databasePassword) {
        $startInfo.EnvironmentVariables['PGPASSWORD'] = $script:databasePassword
    }
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) {
            throw "Could not start $Step."
        }
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
            [void]$process.WaitForExit(10000)
            $timer.Stop()
            $script:summary.Add(("FAIL | {0} | timed out after {1}s | {2}" -f $Step, $TimeoutSeconds, $commandSummary))
            throw "Timed out at step '$Step' running: $commandSummary"
        }
        $process.Refresh()
        $stdout = if (Test-Path -LiteralPath $stdoutPath) { Get-Content -LiteralPath $stdoutPath -Raw } else { '' }
        $stderr = if (Test-Path -LiteralPath $stderrPath) { Get-Content -LiteralPath $stderrPath -Raw } else { '' }
        $timer.Stop()

        $nativeExitCode = [int]$process.ExitCode
        if ($nativeExitCode -ne 0) {
            $script:summary.Add(("FAIL | {0} | exit {1} | {2}" -f $Step, $nativeExitCode, $commandSummary))
            if ($Step -in @('PostgreSQL initialization', 'PostgreSQL startup', 'Synthetic dependency preparation', 'Archive TOC validation', 'Application schema restore', 'Restored schema and data verification')) {
                $diagnostic = @($stderr -split '\r?\n' | Where-Object { $_ -match '\S' } | Select-Object -First 8) -join ' | '
                if ($diagnostic) { Write-ProgressLog ("DIAGNOSTIC | " + $diagnostic) }
            }
            if ($Step -eq 'Application data restore') {
                $category = 'unclassified PostgreSQL data-restore error'
                if ($stderr -match 'duplicate key value violates unique constraint') { $category = 'duplicate-key conflict' }
                elseif ($stderr -match 'violates foreign key constraint') { $category = 'foreign-key conflict' }
                elseif ($stderr -match 'null value in column') { $category = 'not-null constraint conflict' }
                elseif ($stderr -match 'does not exist') { $category = 'missing database object' }
                elseif ($stderr -match 'permission denied') { $category = 'database permission failure' }
                elseif ($stderr -match 'invalid input syntax') { $category = 'invalid archived value for restored schema' }
                elseif ($stderr -match 'no partition') { $category = 'partition routing conflict' }
                $tableMatch = [regex]::Match($stderr, 'COPY failed for table "([^"]+)"')
                $safeTable = if ($tableMatch.Success) { "; table=$($tableMatch.Groups[1].Value)" } else { '' }
                Write-ProgressLog ("DIAGNOSTIC | " + $category + $safeTable + '; row values and detailed server output withheld.')
            }
            throw "Step '$Step' failed with exit code $nativeExitCode`: $commandSummary"
        }
        $script:summary.Add(("PASS | {0} | exit 0 | {1} | {2:n1}s" -f $Step, $commandSummary, $timer.Elapsed.TotalSeconds))
        return [pscustomobject]@{ StdOut = $stdout; StdErr = $stderr; ExitCode = $process.ExitCode }
    }
    finally {
        $process.Dispose()
    }
}

function Write-ProgressLog {
    param([Parameter(Mandatory = $true)][string]$Message)

    $line = '{0:u} | {1}' -f [DateTime]::UtcNow, $Message
    Write-Output $line
    if (Test-Path -LiteralPath $logRoot) {
        Add-Content -LiteralPath $stepLogPath -Value $line -Encoding UTF8
    }
}

function Invoke-LocalSqlFile {
    param([Parameter(Mandatory = $true)][string]$Step, [Parameter(Mandatory = $true)][string]$Path)

    Invoke-BoundedNative -Step $Step -Executable (Join-Path $pgBin 'psql.exe') -Arguments @(
        '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', [string]$script:port,
        '-U', 'postgres', '-d', 'postgres', '-f', $Path
    ) -TimeoutSeconds 90 | Out-Null
}

$exitCode = 0
try {
    if (-not (Test-Path -LiteralPath $backupPath -PathType Leaf)) {
        throw "Verified encrypted backup is not present at the expected path."
    }
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "Backup manifest is not present at the expected path."
    }
    foreach ($tool in @('initdb.exe', 'pg_ctl.exe', 'pg_restore.exe', 'psql.exe')) {
        if (-not (Test-Path -LiteralPath (Join-Path $pgBin $tool) -PathType Leaf)) {
            throw "Required PostgreSQL 17 tool is missing: $tool"
        }
    }

    Set-PrivateDirectoryAcl -Path $workRoot
    Set-PrivateDirectoryAcl -Path $logRoot
    New-Item -ItemType Directory -Path $dataRoot | Out-Null
    Write-ProgressLog 'Restore rehearsal started; original encrypted backup will be preserved.'

    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $expectedHash = '032B922F904BAAA2390744E8F60C5E1BADF0E0AAE9EF7E22B9579B33FAB8D56B'
    $expectedBytes = 11197035
    if ($manifest.environment -ne 'STAGING' -or
        $manifest.archiveVerified -ne $true -or
        $manifest.encryptedReadbackVerified -ne $true -or
        $manifest.archiveSize -ne $expectedBytes -or
        $manifest.archiveSha256 -ne $expectedHash) {
        throw 'Backup manifest does not match the previously verified Staging project.'
    }

    $encryptedBytes = [IO.File]::ReadAllBytes($backupPath)
    $plainBytes = [Security.Cryptography.ProtectedData]::Unprotect(
        $encryptedBytes,
        $null,
        [Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    [IO.File]::WriteAllBytes($archivePath, $plainBytes)
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    $actualBytes = (Get-Item -LiteralPath $archivePath).Length
    $actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash
    if ($actualBytes -ne $expectedBytes -or $actualHash -ne $expectedHash) {
        throw "Decrypted archive verification failed (bytes=$actualBytes, SHA256=$actualHash)."
    }
    Write-ProgressLog "DPAPI readback and archive integrity passed (bytes=$actualBytes; SHA256=$actualHash)."

    $randomBytes = New-Object byte[] 36
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($randomBytes) } finally { $rng.Dispose() }
    $script:databasePassword = [Convert]::ToBase64String($randomBytes) + 'a9!'
    [Array]::Clear($randomBytes, 0, $randomBytes.Length)
    [IO.File]::WriteAllText($passwordFile, $script:databasePassword, [Text.Encoding]::ASCII)
    $pwAcl = Get-Acl -LiteralPath $passwordFile
    $pwAcl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($pwAcl.Access)) {
        [void]$pwAcl.RemoveAccessRuleAll($rule)
    }
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
    foreach ($sid in @($currentSid, $systemSid)) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $sid,
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            [System.Security.AccessControl.AccessControlType]::Allow
        )
        [void]$pwAcl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $passwordFile -AclObject $pwAcl

    Write-ProgressLog 'Initializing a disposable PostgreSQL 17 cluster with SCRAM password authentication.'
    Invoke-BoundedNative -Step 'PostgreSQL initialization' -Executable (Join-Path $pgBin 'initdb.exe') -Arguments @(
        '-D', $dataRoot, '-U', 'postgres', '--auth-local=scram-sha-256', '--auth-host=scram-sha-256',
        '--pwfile', $passwordFile, '--encoding=UTF8', '--no-instructions'
    ) -TimeoutSeconds 120 | Out-Null

    Write-ProgressLog "Starting the disposable database bound to 127.0.0.1:$($script:port)."
    $startOptions = "-h 127.0.0.1 -p $($script:port) -c listen_addresses=127.0.0.1 -c password_encryption=scram-sha-256"
    $script:serverStarted = $true
    Invoke-BoundedNative -Step 'PostgreSQL startup' -Executable (Join-Path $pgBin 'pg_ctl.exe') -Arguments @(
        '-D', $dataRoot, '-l', (Join-Path $workRoot 'postgres-server.log'), '-o', $startOptions,
        '-w', '-t', '60', 'start'
    ) -TimeoutSeconds 75 | Out-Null

    $prepSql = Join-Path $workRoot 'prepare.sql'
    $prepare = @'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE supabase_admin NOLOGIN;
CREATE ROLE supabase_auth_admin NOLOGIN;
CREATE ROLE authenticator NOLOGIN;
CREATE SCHEMA auth;
CREATE SCHEMA supabase_migrations;
CREATE EXTENSION citext;
CREATE EXTENSION pgcrypto;
CREATE EXTENSION "uuid-ossp";
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $body$
  SELECT NULLIF(current_setting('request.jwt.claim.role', true), '')
$body$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $body$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$body$;
CREATE PUBLICATION supabase_realtime;
'@
    [IO.File]::WriteAllText($prepSql, $prepare, [Text.Encoding]::UTF8)
    Write-ProgressLog 'Preparing synthetic Supabase roles, auth helpers, extensions, migration schema and realtime publication.'
    Invoke-LocalSqlFile -Step 'Synthetic dependency preparation' -Path $prepSql

    Write-ProgressLog 'Inspecting archive TOC before restoring only public and supabase_migrations.'
    $toc = Invoke-BoundedNative -Step 'Archive TOC validation' -Executable (Join-Path $pgBin 'pg_restore.exe') -Arguments @(
        '--list', $archivePath
    ) -TimeoutSeconds 60
    $requiredTocPatterns = @{
        'public table definitions' = '\bTABLE\s+public\s+\S+'
        'public table data' = '\bTABLE DATA\s+public\s+\S+'
        'migration ledger definition' = '\bTABLE\s+supabase_migrations\s+schema_migrations\b'
        'migration ledger data' = '\bTABLE DATA\s+supabase_migrations\s+schema_migrations\b'
    }
    foreach ($entry in $requiredTocPatterns.GetEnumerator()) {
        if ($toc.StdOut -notmatch $entry.Value) {
            throw "The archive TOC lacks required entry: $($entry.Key)."
        }
    }

    Write-ProgressLog 'Restoring public and supabase_migrations schema objects.'
    Invoke-BoundedNative -Step 'Application schema restore' -Executable (Join-Path $pgBin 'pg_restore.exe') -Arguments @(
        '--exit-on-error', '--no-owner', '--schema=public', '--schema=supabase_migrations',
        '--schema-only', '-h', '127.0.0.1', '-p', [string]$script:port, '-U', 'postgres', '-d', 'postgres',
        $archivePath
    ) -TimeoutSeconds 300 | Out-Null

    Write-ProgressLog 'Restoring public and migration-ledger data in one transaction.'
    Invoke-BoundedNative -Step 'Application data restore' -Executable (Join-Path $pgBin 'pg_restore.exe') -Arguments @(
        '--exit-on-error', '--single-transaction', '--disable-triggers', '--no-owner', '--schema=public', '--schema=supabase_migrations',
        '--data-only', '-h', '127.0.0.1', '-p', [string]$script:port, '-U', 'postgres', '-d', 'postgres',
        $archivePath
    ) -TimeoutSeconds 600 | Out-Null

    $verifySql = Join-Path $workRoot 'verify.sql'
    $verify = @"
CREATE TEMP TABLE restore_counts (table_name text PRIMARY KEY, row_count bigint NOT NULL);
CREATE TEMP TABLE restore_fk_checks (table_name text, constraint_name text, violation_count bigint NOT NULL);
DO `$count`$
DECLARE r record; n bigint;
BEGIN
  FOR r IN
    SELECT tablename AS table_name FROM pg_tables WHERE schemaname='public' ORDER BY tablename
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', r.table_name) INTO n;
    INSERT INTO restore_counts VALUES (r.table_name, n);
  END LOOP;
END
`$count`$;
DO `$fk`$
DECLARE f record; join_predicate text; all_nonnull text; all_null text;
        child_relation text; parent_relation text; where_predicate text; n bigint;
BEGIN
  FOR f IN
    SELECT con.conname, con.conkey, con.confkey, con.confmatchtype,
           child_ns.nspname AS child_schema, child.relname AS child_table,
           parent_ns.nspname AS parent_schema, parent.relname AS parent_table
    FROM pg_constraint con
    JOIN pg_class child ON child.oid=con.conrelid
    JOIN pg_namespace child_ns ON child_ns.oid=child.relnamespace
    JOIN pg_class parent ON parent.oid=con.confrelid
    JOIN pg_namespace parent_ns ON parent_ns.oid=parent.relnamespace
    WHERE con.contype='f' AND child_ns.nspname='public'
  LOOP
    SELECT string_agg(format('c.%I = p.%I', ca.attname, pa.attname), ' AND ' ORDER BY ck.ord),
           string_agg(format('c.%I IS NOT NULL', ca.attname), ' AND ' ORDER BY ck.ord),
           string_agg(format('c.%I IS NULL', ca.attname), ' AND ' ORDER BY ck.ord)
      INTO join_predicate, all_nonnull, all_null
      FROM unnest(f.conkey) WITH ORDINALITY ck(attnum, ord)
      JOIN unnest(f.confkey) WITH ORDINALITY pk(attnum, ord) ON pk.ord=ck.ord
      JOIN pg_attribute ca ON ca.attrelid=format('%I.%I', f.child_schema, f.child_table)::regclass AND ca.attnum=ck.attnum
      JOIN pg_attribute pa ON pa.attrelid=format('%I.%I', f.parent_schema, f.parent_table)::regclass AND pa.attnum=pk.attnum;
    child_relation := format('%I.%I', f.child_schema, f.child_table);
    parent_relation := format('%I.%I', f.parent_schema, f.parent_table);
    IF f.confmatchtype='f' THEN
      where_predicate := format('NOT (%s) AND (NOT (%s) OR NOT EXISTS (SELECT 1 FROM %s p WHERE %s))',
                                all_null, all_nonnull, parent_relation, join_predicate);
    ELSE
      where_predicate := format('(%s) AND NOT EXISTS (SELECT 1 FROM %s p WHERE %s)',
                                all_nonnull, parent_relation, join_predicate);
    END IF;
    EXECUTE format('SELECT count(*) FROM %s c WHERE %s', child_relation, where_predicate) INTO n;
    INSERT INTO restore_fk_checks VALUES (child_relation, f.conname, n);
  END LOOP;
END
`$fk`$;
SELECT table_name || E'\t' || row_count FROM restore_counts ORDER BY table_name;
SELECT 'PUBLIC_TABLES' || E'\t' || count(*) FROM restore_counts;
SELECT 'PUBLIC_ROWS_TOTAL' || E'\t' || COALESCE(sum(row_count), 0) FROM restore_counts;
SELECT 'MIGRATION_LEDGER' || E'\t' || count(*) FROM supabase_migrations.schema_migrations;
SELECT 'MIGRATION_ENTRY' || E'\t' || version || E'\t' || COALESCE(name, '')
FROM supabase_migrations.schema_migrations ORDER BY version;
SELECT 'FK_VIOLATIONS_TOTAL' || E'\t' || COALESCE(sum(violation_count), 0) FROM restore_fk_checks;
SELECT table_name || E'\t' || constraint_name || E'\t' || violation_count
FROM restore_fk_checks WHERE violation_count > 0 ORDER BY table_name, constraint_name;
SELECT 'RLS_ENABLED_TABLES' || E'\t' || count(*)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity;
SELECT 'FORCED_RLS_TABLES' || E'\t' || count(*)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relkind='r' AND c.relforcerowsecurity;
SELECT 'INSTALLED_EXTENSIONS' || E'\t' || string_agg(extname, ',' ORDER BY extname) FROM pg_extension;
SELECT 'AUTH_HELPERS' || E'\t' || count(*)
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='auth' AND p.proname IN ('role','jwt');
"@
    [IO.File]::WriteAllText($verifySql, $verify, [Text.Encoding]::UTF8)
    Write-ProgressLog 'Verifying critical application table row counts and migration ledger.'
    $verification = Invoke-BoundedNative -Step 'Restored schema and data verification' -Executable (Join-Path $pgBin 'psql.exe') -Arguments @(
        '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-A', '-t', '-F', "`t",
        '-h', '127.0.0.1', '-p', [string]$script:port, '-U', 'postgres', '-d', 'postgres', '-f', $verifySql
    ) -TimeoutSeconds 180
    $verificationLines = @($verification.StdOut -split '\r?\n' | Where-Object { $_ -match '\S' })
    foreach ($line in $verificationLines) {
        Write-ProgressLog ("VERIFY | " + $line)
    }
    if (-not ($verificationLines | Where-Object { $_ -match '^MIGRATION_LEDGER\t[1-9]\d*$' })) {
        throw 'Restored migration ledger is missing or empty.'
    }
    if (-not ($verificationLines | Where-Object { $_ -match '^AUTH_HELPERS\t2$' })) {
        throw 'Synthetic auth helper verification failed.'
    }

    Write-ProgressLog 'Offline Staging backup restore rehearsal passed for the restored application schemas.'
}
catch {
    $exitCode = 1
    Write-ProgressLog ("FAIL | " + $_.Exception.Message)
}
finally {
    $postmasterPidFile = Join-Path $dataRoot 'postmaster.pid'
    $portListener = Get-NetTCPConnection -LocalPort $script:port -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -eq '127.0.0.1' } |
        Select-Object -First 1
    $postmasterPid = $null
    if (Test-Path -LiteralPath $postmasterPidFile) {
        $pidLine = Get-Content -LiteralPath $postmasterPidFile -TotalCount 1
        if ($pidLine -match '^\d+$') { $postmasterPid = [int]$pidLine }
    }
    if ($script:serverStarted -and $portListener -and $postmasterPid -eq $portListener.OwningProcess) {
        try {
            Invoke-BoundedNative -Step 'PostgreSQL shutdown' -Executable (Join-Path $pgBin 'pg_ctl.exe') -Arguments @(
                '-D', $dataRoot, '-m', 'fast', '-w', '-t', '30', 'stop'
            ) -TimeoutSeconds 40 | Out-Null
        }
        catch {
            $exitCode = 1
            Write-ProgressLog ("FAIL | PostgreSQL shutdown: " + $_.Exception.Message)
        }
    }
    if ($script:databasePassword) {
        $script:databasePassword = $null
        [Environment]::SetEnvironmentVariable('PGPASSWORD', $null, 'Process')
    }
    foreach ($entry in $script:summary) {
        Add-Content -LiteralPath $stepLogPath -Value $entry -Encoding UTF8
    }
    if (Test-Path -LiteralPath $passwordFile) {
        try {
            $length = (Get-Item -LiteralPath $passwordFile).Length
            $zeros = New-Object byte[] $length
            [IO.File]::WriteAllBytes($passwordFile, $zeros)
            Remove-Item -LiteralPath $passwordFile -Force
        }
        catch {
            $exitCode = 1
            Write-ProgressLog 'FAIL | Could not remove the temporary initialization password file.'
        }
    }
    $clusterStillListening = Get-NetTCPConnection -LocalPort $script:port -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.OwningProcess -eq $postmasterPid }
    if ($clusterStillListening) {
        $exitCode = 1
        Write-ProgressLog "FAIL | Disposable database did not stop; retained private cluster path for manual cleanup: $workRoot"
    }
    elseif (Test-Path -LiteralPath $workRoot) {
        try { Remove-Item -LiteralPath $workRoot -Recurse -Force -ErrorAction Stop }
        catch {
            $exitCode = 1
            Write-ProgressLog ("FAIL | Temporary restore cleanup failed for the exact run directory: $workRoot")
        }
    }
    Write-ProgressLog "Private step log: $stepLogPath"
    Write-ProgressLog "Restore rehearsal exit code: $exitCode"
}
exit $exitCode
