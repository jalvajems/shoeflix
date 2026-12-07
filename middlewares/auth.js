const STATUS_CODES = require('../constants/statusCodes');
const User=require("../models/userSchema")


const isJsonRequest = (req) =>
    req.xhr ||
    (req.headers.accept && req.headers.accept.includes('application/json')) ||
    (req.headers['content-type'] && req.headers['content-type'].includes('application/json'));

const sendUnauthenticated = (req, res) => {
    if (isJsonRequest(req)) {
        return res.status(STATUS_CODES.UNAUTHORIZED).json({
            status: false,
            success: false,
            message: "Please log in to continue"
        });
    }
    return res.redirect('/login');
};

const userAuth = async (req, res, next) => {
    try {
      if (req.session.user) {
        const userData = await User.findById(req.session.user) 
        
        if (!userData || userData.isBlocked) {
          req.session.destroy((err) => {
            if (err) {
              return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).send("Error destroying session")
            }
            return sendUnauthenticated(req, res)
          });
        } else {
          return next()
        }
      } else {
        return sendUnauthenticated(req, res)
      }
    } catch (err) {
      console.error("User authentication error:", err)
      return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).send("Internal Server Error")
    }
  }
  
const adminAuth=(req,res,next)=>{
if(req.session.admin){
    next()
}else{
    res.redirect("/admin/login")
}
}
module.exports={
    userAuth,
    adminAuth
}