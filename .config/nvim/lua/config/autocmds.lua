-- .config/nvim/lua/config/autocmds.lua
--
-- File for autocmds
--
-- last update: 2026.12.10.

-- Autocmds are automatically loaded on the VeryLazy event
-- Default autocmds that are always set: https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/autocmds.lua
--
-- Add any additional autocmds here
-- with `vim.api.nvim_create_autocmd`
--
-- Or remove existing autocmds by their group name (which is prefixed with `lazyvim_` for the defaults)
-- e.g. vim.api.nvim_del_augroup_by_name("lazyvim_wrap_spell")

-- activate built-in undotree plugin (nvim 0.12+): enables `:Undotree`
--
-- NOTE: not wrapped in a `VimEnter` autocmd: LazyVim loads this file on `VeryLazy`
-- (after VimEnter) when nvim starts without file arguments, so it would never fire
pcall(vim.cmd.packadd, "nvim.undotree")

-- FIXME: not working in mosh (https://github.com/mobile-shell/mosh/issues/352)
vim.api.nvim_create_autocmd({ "VimLeave" }, {
	callback = function()
		vim.opt.guicursor = "a:ver1-blinkon1"
	end,
}) -- NOTE: for fixing cursor in tmux

-- highlight on yank (override LazyVim default to disable on visual yank)
vim.api.nvim_del_augroup_by_name("lazyvim_highlight_yank")
vim.api.nvim_create_augroup("etc", { clear = true })
vim.api.nvim_create_autocmd("TextYankPost", {
	group = "etc",
	pattern = "*",
	callback = function()
		-- NOTE: `vim.hl.on_yank` is deprecated in nvim 0.13 (removed in 0.14)
		local hl_op = vim.hl.hl_op or vim.hl.on_yank
		hl_op({ on_visual = false })
	end,
})

-- keep windows equally sized
vim.api.nvim_create_augroup("Random", { clear = true })
vim.api.nvim_create_autocmd("VimResized", {
	group = "Random",
	desc = "Keep windows equally resized",
	command = "tabdo wincmd =",
})
vim.api.nvim_create_autocmd("ModeChanged", {
	group = vim.api.nvim_create_augroup("diagnostic_redraw", {}),
	callback = function()
		pcall(vim.diagnostic.show)
	end,
})

-- disable diagnostics for Lazy
local lazy_diag = vim.api.nvim_create_augroup("LazyDiagnostics", { clear = true })
-- (when opening Lazy)
vim.api.nvim_create_autocmd("FileType", {
	group = lazy_diag,
	pattern = "lazy",
	callback = function()
		vim.diagnostic.enable(false, { bufnr = 0 }) -- current buffer
	end,
})
-- (when closing Lazy)
vim.api.nvim_create_autocmd("BufLeave", {
	group = lazy_diag,
	pattern = "*",
	callback = function()
		vim.diagnostic.enable(true, { bufnr = 0 }) -- current buffer
	end,
})

-- change highlight color for function signature help
vim.api.nvim_create_autocmd("ColorScheme", {
	pattern = "*",
	desc = "Custom LSP signature highlights",
	callback = function()
		vim.api.nvim_set_hl(0, "LspSignatureActiveParameter", {
			bg = "#000000",
			fg = "#ff0000",
			bold = true, -- Optionally add styles
		})
	end,
})

-- FIXME: background transparency not working since NVIM v0.12.0-dev+
vim.api.nvim_create_autocmd("ColorScheme", {
	pattern = "*",
	callback = function()
		local hl_groups = {
			"Normal",
			"NormalNC",
			--"NormalFloat",
			--"FloatBorder",
			"StatusLine",
			"StatusLineNC",
			"SignColumn",
			"WinSeparator",
			"EndOfBuffer",
			"MsgArea",
			"Pmenu",
			--"PmenuSel",
			--"PmenuSbar",
			--"PmenuThumb",
			--"LineNr",
			--"CursorLineNr",
			"Folded",
			"CursorLine",
			"CursorColumn",
			"NvimTreeNormal",
			"NeoTreeNormal",
			"NeoTreeNormalNC",
			"WinBar",
			"WinBarNC",
			"Question",
			"WildMenu",
			"TabLine",
			"TabLineSel",
			"TabLineFill",
		}
		for _, grp in ipairs(hl_groups) do
			vim.api.nvim_set_hl(0, grp, { bg = "none", ctermbg = "none" })
		end
	end,
})
