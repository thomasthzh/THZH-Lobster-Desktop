on isOpenClawRunning()
	try
		do shell script "/bin/zsh -lc 'openclaw health --timeout 3000 >/dev/null 2>&1'"
		return true
	on error
		return false
	end try
end isOpenClawRunning

on stopOpenClaw()
	-- Prefer service stop; fallback to killing foreground gateway run
	do shell script "/bin/zsh -lc 'openclaw gateway stop >/dev/null 2>&1 || pkill -f \"openclaw gateway run\" || true'"
end stopOpenClaw

on startOpenClaw()
	-- Prefer service start; fallback to background gateway run
	do shell script "/bin/zsh -lc 'openclaw gateway start >/dev/null 2>&1 || (nohup openclaw gateway run >/tmp/openclaw-gateway.log 2>&1 &) || true'"
end startOpenClaw

set runningNow to isOpenClawRunning()

if runningNow then
	set userChoice to button returned of (display dialog "检测到 OpenClaw 已开启，是否关闭？" buttons {"取消", "关闭"} default button "关闭" with icon caution)
	if userChoice is "关闭" then
		try
			stopOpenClaw()
			display dialog "已执行关闭 OpenClaw。" buttons {"好"} default button "好" with icon note
		on error errMsg
			display dialog "关闭失败：" & errMsg buttons {"好"} default button "好" with icon stop
		end try
	end if
else
	set userChoice to button returned of (display dialog "检测到 OpenClaw 未开启，是否启动？" buttons {"取消", "启动"} default button "启动" with icon note)
	if userChoice is "启动" then
		try
			startOpenClaw()
			display dialog "已执行启动 OpenClaw。" buttons {"好"} default button "好" with icon note
		on error errMsg
			display dialog "启动失败：" & errMsg buttons {"好"} default button "好" with icon stop
		end try
	end if
end if
