const passport=require("passport")
const GoogleStrategy=require("passport-google-oauth20")
const User=require("../models/userSchema")
const { callbackPromise } = require("nodemailer/lib/shared")
const env=require("dotenv").config()

console.log(process.env.GOOGLE_CLIENT_ID);

passport.use(new GoogleStrategy({
    clientID:process.env.GOOGLE_CLIENT_ID,
    clientSecret:process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: process.env.GOOGLE_CALLBACK_URL || '/auth/google/callback',
    proxy: true
},


async (asseccToken,refreshToken,profile,done)=>{
    console.log('passport initialized',profile);
    
    try {
        let user = await User.findOne({ googleId: profile.id });
        if (user) {
            return done(null, user);
        }

        const email = profile.emails && profile.emails[0] ? profile.emails[0].value : null;
        if (email) {
            user = await User.findOne({ email: email });
            if (user) {
                user.googleId = profile.id;
                await user.save();
                return done(null, user);
            }
        }

        user = new User({
            name: profile.displayName,
            email: email,
            googleId: profile.id,
        });
        await user.save();
        return done(null, user);
    } catch (error) {
        return done(error, null);
    }
}
));

passport.serializeUser((user,done)=>{
    done(null,user.id)
})

passport.deserializeUser((id,done)=>{
    User.findById(id)
    .then(user=>{
        done(null,user)
    })
    .catch(err=>{
        done(err,null)
    })
})

module.exports=passport