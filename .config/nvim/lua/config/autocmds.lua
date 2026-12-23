-- .config/nvim/lua/config/autocmds.lua
--
-- File for autocmds
--
-- last update: 2026.12.23.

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
		vim.hl.hl_op({ on_visual = false })
	end,
})

-- disable diagnostics for Lazy
vim.api.nvim_create_autocmd("FileType", {
	group = vim.api.nvim_create_augroup("LazyDiagnostics", { clear = true }),
	pattern = "lazy",
	callback = function(ev)
		vim.diagnostic.enable(false, { bufnr = ev.buf })
	end,
})
